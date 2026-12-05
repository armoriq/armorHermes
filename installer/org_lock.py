"""Merge an organization lock into Hermes' root-owned managed config.

The installer runs this as the user, with the Hermes venv Python (it has PyYAML), to write the new
config to a temp file; only `sudo install` (no Python) then puts it in place, so no user-writable
code ever runs as root:

    python org_lock.py render [--current /etc/hermes/config.yaml] --out new.yaml \
        [--user-config ~/.hermes/config.yaml] [--telemetry] \
        [--record /etc/hermes/armorhermes-lock.json] [--record-out lock.json] [--new-dir]
    python org_lock.py unlock --current /etc/hermes/config.yaml [--record lock.json] --out new.yaml
    python org_lock.py check (--managed-dir /etc/hermes | --file new.yaml)

The lock pins both plugin lists: the enabled list gains armorhermes and the
disabled list keeps the admin's entries without armorhermes. Hermes replaces a list wholesale, so a
pinned list is all the user gets. It also sets approvals.mode: manual and model.openai_runtime: auto
(Hermes' own runtime, not the Codex app-server, whose tool calls the plugin never sees). Org
telemetry follows the last render: --telemetry turns it on, its absence turns it off. Other keys are
kept. A file that does not parse, or a key with the wrong shape, is refused and left untouched.

The record (armorhermes-lock.json beside the managed config; Hermes reads only config.yaml and .env
there) keeps each pinned key as it was before the first lock and as the lock wrote it. Unlock puts
back every key that still holds the lock's value and keeps one the admin changed since; a lock that
made the file leaves nothing behind.
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import sys
import tempfile
from pathlib import Path

import yaml

PRODUCT = "armorhermes"
APPROVAL_MODE = "manual"
OPENAI_RUNTIME = "auto"
RECORD_VERSION = 1
LOCK_KEYS = (
    ("plugins", "enabled"),
    ("plugins", "disabled"),
    ("approvals", "mode"),
    ("model", "openai_runtime"),
    ("plugins", "entries", PRODUCT, "settings", "telemetry"),
)
SECTIONS = (
    ("plugins",),
    ("plugins", "entries"),
    ("plugins", "entries", PRODUCT),
    ("plugins", "entries", PRODUCT, "settings"),
    ("approvals",),
    ("model",),
)


def _load_config(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except (yaml.YAMLError, OSError, UnicodeDecodeError) as exc:
        raise ValueError(f"{path} is not valid YAML ({exc})") from exc
    if data is None:
        return {}
    if not isinstance(data, dict):
        raise ValueError(f"{path} is not a YAML mapping")  # noqa: TRY004
    return data


def _section(parent: dict, key: str, path: Path) -> dict:
    value = parent.setdefault(key, {})
    if not isinstance(value, dict):
        raise ValueError(f"{path}: {key} must be a mapping, not {type(value).__name__}")  # noqa: TRY004
    return value


def _enabled(plugins: dict, path: Path) -> list:
    value = plugins.get("enabled")
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise ValueError(f"{path}: plugins.enabled must be a list of plugin names")
    return value


def _user_enabled(user_config: Path | None) -> list[str]:
    if user_config is None or not user_config.exists():
        return []
    data = _load_config(user_config)
    plugins = data.get("plugins")
    if plugins is None:
        return []
    if not isinstance(plugins, dict):
        raise ValueError(f"{user_config}: plugins must be a mapping")  # noqa: TRY004
    return _enabled(plugins, user_config)


def _names(plugins: dict, key: str, path: Path) -> list:
    value = plugins.get(key)
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise ValueError(f"{path}: plugins.{key} must be a list of plugin names")
    return value


def _telemetry(plugins: dict, path: Path, on: bool) -> None:
    if on:
        settings = _section(_section(_section(plugins, "entries", path), PRODUCT, path), "settings", path)
        settings["telemetry"] = True
        return
    entries = plugins.get("entries")
    own = entries.get(PRODUCT) if isinstance(entries, dict) else None
    settings = own.get("settings") if isinstance(own, dict) else None
    if isinstance(settings, dict):
        settings.pop("telemetry", None)


def _merge(data: dict, path: Path, user_enabled: list[str], telemetry: bool) -> dict:
    plugins = _section(data, "plugins", path)
    merged: list[str] = []
    for name in [*_enabled(plugins, path), *user_enabled, PRODUCT]:
        if name not in merged:
            merged.append(name)
    plugins["enabled"] = merged
    # Both lists must be pinned: a pinned enabled list stops `plugins disable` from unloading the
    # plugin, and a pinned disabled list without armorhermes stops the user from adding it there.
    plugins["disabled"] = [name for name in _names(plugins, "disabled", path) if name != PRODUCT]

    approvals = _section(data, "approvals", path)
    approvals["mode"] = APPROVAL_MODE

    model = _section(data, "model", path)
    model["openai_runtime"] = OPENAI_RUNTIME

    _telemetry(plugins, path, telemetry)
    return data


def _unlock(data: dict, path: Path, telemetry_off: bool = True) -> dict:
    plugins = data.get("plugins")
    if plugins is None:
        return data
    if not isinstance(plugins, dict):
        raise ValueError(f"{path}: plugins must be a mapping")  # noqa: TRY004
    if isinstance(plugins.get("enabled"), list):
        plugins["enabled"] = [name for name in _enabled(plugins, path) if name != PRODUCT]
    if telemetry_off:
        _telemetry(plugins, path, False)
    return data


def _get(data: dict, keys: tuple) -> tuple[bool, object]:
    node: object = data
    for key in keys:
        if not isinstance(node, dict) or key not in node:
            return False, None
        node = node[key]
    return True, node


def _snapshot(data: dict) -> dict:
    keys = {}
    for key in LOCK_KEYS:
        present, value = _get(data, key)
        keys[".".join(key)] = {"present": present, "value": value}
    return keys


def _record(before: dict, after: dict, previous: dict | None, existed: bool, new_dir: bool) -> dict:
    # A re-lock keeps the earlier "before" only for keys that still hold what the last lock wrote; a key
    # the admin changed since takes its current value as the one to restore.
    current = _snapshot(before)
    if previous is not None:
        kept = {key: previous["before"][key] if current[key] == previous["after"][key] else current[key] for key in current}
        return {**previous, "before": kept, "after": _snapshot(after)}
    sections = [".".join(section) for section in SECTIONS if isinstance(_get(before, section)[1], dict)]
    return {
        "version": RECORD_VERSION,
        "file": existed,
        "new_dir": new_dir,
        "before": current,
        "sections": sections,
        "after": _snapshot(after),
    }


def _valid_keys(value: object) -> bool:
    return (
        isinstance(value, dict)
        and set(value) == {".".join(key) for key in LOCK_KEYS}
        and all(isinstance(entry, dict) and isinstance(entry.get("present"), bool) and "value" in entry for entry in value.values())
    )


def _load_record(path: Path | None) -> dict | None:
    if path is None or not path.exists():
        return None
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"{path} is not a valid lock record ({exc})") from exc
    if not isinstance(record, dict) or record.get("version") != RECORD_VERSION:
        raise ValueError(f"{path} is not a lock record this version understands; delete it to remove the lock without restoring")
    shaped = (
        isinstance(record.get("file"), bool)
        and isinstance(record.get("new_dir"), bool)
        and isinstance(record.get("sections"), list)
        and all(isinstance(section, str) for section in record["sections"])
        and _valid_keys(record.get("before"))
        and _valid_keys(record.get("after"))
    )
    if not shaped:
        raise ValueError(f"{path} is not a well-formed lock record; delete it to remove the lock without restoring")
    return record


def _restore(data: dict, record: dict) -> list[str]:
    """Put back each key that still holds the lock's value; returns what changed, for the admin to see."""
    changes = []
    for key in LOCK_KEYS:
        dotted = ".".join(key)
        now = _snapshot(data)[dotted]
        prior = record["before"][dotted]
        if now != record["after"][dotted] or now == prior:
            continue
        parent = data
        for part in key[:-1]:
            parent = parent.setdefault(part, {})
        if prior["present"]:
            parent[key[-1]] = prior["value"]
            changes.append(f"restored {dotted}")
        else:
            parent.pop(key[-1], None)
            changes.append(f"removed {dotted}")
    return changes


def _prune(data: dict, record: dict) -> None:
    """Drop the sections the lock created and left empty, deepest first."""
    for section in reversed(SECTIONS):
        if ".".join(section) in record["sections"]:
            continue
        _, parent = _get(data, section[:-1])
        if isinstance(parent, dict) and parent.get(section[-1]) == {}:
            del parent[section[-1]]


def removes(data: dict, record_path: Path | None) -> list[str]:
    """What the installer takes out after unlock: the file the lock made, and the folder it made."""
    record = _load_record(record_path)
    if data or record is None or record["file"]:
        return []
    return ["file", "dir"] if record["new_dir"] else ["file"]


def render(
    current: Path | None,
    out: Path,
    user_enabled: list[str],
    telemetry: bool,
    record: Path | None = None,
    record_out: Path | None = None,
    new_dir: bool = False,
) -> dict:
    """Write *current* with the lock merged in to *out*, and the record to *record_out*; *current* is never changed."""
    before = _load_config(current) if current else {}
    previous = _load_record(record)
    merged = _merge(copy.deepcopy(before), current or out, user_enabled, telemetry)
    _write(out, merged)
    if record_out is not None:
        existed = current is not None and current.exists()
        _write_text(record_out, json.dumps(_record(before, merged, previous, existed, new_dir), indent=2) + "\n")
    return merged


def unlock(current: Path, out: Path, record: Path | None = None, changes: list[str] | None = None) -> dict:
    """Write *current* without the lock to *out*: with the record, as the admin had it before the lock.

    *changes*, when given, collects one line per key the record put back or removed."""
    data = _load_config(current)
    saved = _load_record(record)
    restored = _restore(data, saved) if saved is not None else []
    data = _unlock(data, current, telemetry_off=saved is None)
    if saved is not None:
        _prune(data, saved)
    _write(out, data)
    if changes is not None:
        changes.extend(restored)
    return data


def apply(path: Path, user_enabled: list[str], telemetry: bool) -> dict:
    """Merge the lock into *path* in place (for an admin's own use; the installer uses render)."""
    merged = render(path if path.exists() else None, path, user_enabled, telemetry)
    problems = check(path)
    if problems:
        raise ValueError("the managed config did not re-read as locked: " + "; ".join(problems))
    return merged


def _write(path: Path, data: dict) -> None:
    _write_text(path, yaml.safe_dump(data, sort_keys=False))


def _write_text(path: Path, text: str) -> None:
    path.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp, 0o644)
        os.replace(temp, path)
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise


def check(path: Path) -> list[str]:
    """Every reason *path* is not a complete lock; empty means locked."""
    if not path.exists():
        return [f"{path} does not exist"]
    try:
        data = _load_config(path)
    except ValueError as exc:
        return [str(exc)]
    problems: list[str] = []
    plugins = data.get("plugins")
    if not isinstance(plugins, dict):
        return [f"{path}: plugins must be a mapping"]
    enabled = plugins.get("enabled")
    if not isinstance(enabled, list) or PRODUCT not in enabled:
        problems.append(f"{path}: plugins.enabled must list {PRODUCT}")
    disabled = plugins.get("disabled")
    if not isinstance(disabled, list):
        problems.append(f"{path}: plugins.disabled must be a pinned list")
    elif PRODUCT in disabled:
        problems.append(f"{path}: plugins.disabled must not list {PRODUCT}")
    approvals = data.get("approvals")
    mode = approvals.get("mode") if isinstance(approvals, dict) else None
    if mode != APPROVAL_MODE:
        problems.append(f"{path}: approvals.mode must be {APPROVAL_MODE}")
    model = data.get("model")
    runtime = model.get("openai_runtime") if isinstance(model, dict) else None
    if runtime != OPENAI_RUNTIME:
        problems.append(f"{path}: model.openai_runtime must be {OPENAI_RUNTIME}")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="ArmorHermes organization lock for Hermes")
    sub = parser.add_subparsers(dest="command", required=True)
    render_cmd = sub.add_parser("render", help="write the managed config with the lock merged in")
    render_cmd.add_argument("--current")
    render_cmd.add_argument("--out", required=True)
    render_cmd.add_argument("--user-config")
    render_cmd.add_argument("--telemetry", action="store_true")
    render_cmd.add_argument("--record")
    render_cmd.add_argument("--record-out")
    render_cmd.add_argument("--new-dir", action="store_true")
    unlock_cmd = sub.add_parser("unlock", help="write the managed config without the lock")
    unlock_cmd.add_argument("--current", required=True)
    unlock_cmd.add_argument("--record")
    unlock_cmd.add_argument("--out", required=True)
    apply_cmd = sub.add_parser("apply", help="merge the lock into the managed config in place")
    apply_cmd.add_argument("--managed-dir", required=True)
    apply_cmd.add_argument("--user-config")
    apply_cmd.add_argument("--telemetry", action="store_true")
    check_cmd = sub.add_parser("check", help="report what is missing from the lock")
    where = check_cmd.add_mutually_exclusive_group(required=True)
    where.add_argument("--managed-dir")
    where.add_argument("--file")
    args = parser.parse_args(argv)

    try:
        if args.command == "render":
            user_enabled = _user_enabled(Path(args.user_config) if args.user_config else None)
            render(
                Path(args.current) if args.current else None,
                Path(args.out),
                user_enabled,
                args.telemetry,
                record=Path(args.record) if args.record else None,
                record_out=Path(args.record_out) if args.record_out else None,
                new_dir=args.new_dir,
            )
            print(f"rendered {args.out}")
            return 0
        if args.command == "unlock":
            record = Path(args.record) if args.record else None
            changes: list[str] = []
            data = unlock(Path(args.current), Path(args.out), record=record, changes=changes)
            print(f"rendered {args.out}")
            for change in changes:
                print(change)
            gone = removes(data, record)
            if gone:
                print("remove: " + " ".join(gone))
            return 0
        if args.command == "apply":
            path = Path(args.managed_dir) / "config.yaml"
            user_enabled = _user_enabled(Path(args.user_config) if args.user_config else None)
            apply(path, user_enabled, args.telemetry)
            print(f"locked {path}")
            return 0
        path = Path(args.file) if args.file else Path(args.managed_dir) / "config.yaml"
        problems = check(path)
    except (ValueError, OSError, TypeError) as exc:
        print(f"org_lock: {exc}", file=sys.stderr)
        return 1
    if problems:
        for problem in problems:
            print(f"org_lock: {problem}", file=sys.stderr)
        return 1
    print(f"{path} is locked")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
