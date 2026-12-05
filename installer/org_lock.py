"""Merge an organization lock into Hermes' root-owned managed config.

The installer runs this as the user, with the Hermes venv Python (it has PyYAML), to write the new
config to a temp file; only `sudo install` (no Python) then puts it in place, so no user-writable
code ever runs as root:

    python org_lock.py render [--current /etc/hermes/config.yaml] --out new.yaml \
        [--user-config ~/.hermes/config.yaml] [--telemetry]
    python org_lock.py unlock --current /etc/hermes/config.yaml --out new.yaml
    python org_lock.py check (--managed-dir /etc/hermes | --file new.yaml)

The lock pins both plugin lists (F5 in spike/FINDINGS.md): the enabled list gains armorhermes and the
disabled list keeps the admin's entries without armorhermes. Hermes replaces a list wholesale, so a
pinned list is all the user gets. It also sets approvals.mode: manual and model.openai_runtime: auto
(Hermes' own runtime, not the Codex app-server, whose tool calls the plugin never sees). Org
telemetry follows the last render: --telemetry turns it on, its absence turns it off. Other keys are
kept. A file that does not parse, or a key with the wrong shape, is refused and left untouched.
"""

from __future__ import annotations

import argparse
import os
import sys
import tempfile
from pathlib import Path

import yaml

PRODUCT = "armorhermes"
APPROVAL_MODE = "manual"
OPENAI_RUNTIME = "auto"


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


def _unlock(data: dict, path: Path) -> dict:
    plugins = data.get("plugins")
    if plugins is None:
        return data
    if not isinstance(plugins, dict):
        raise ValueError(f"{path}: plugins must be a mapping")  # noqa: TRY004
    plugins["enabled"] = [name for name in _enabled(plugins, path) if name != PRODUCT]
    _telemetry(plugins, path, False)
    return data


def render(current: Path | None, out: Path, user_enabled: list[str], telemetry: bool) -> dict:
    """Write *current* with the lock merged in to *out*; *current* is never changed."""
    merged = _merge(_load_config(current) if current else {}, current or out, user_enabled, telemetry)
    _write(out, merged)
    return merged


def unlock(current: Path, out: Path) -> dict:
    """Write *current* without armorhermes in the enabled list or org telemetry to *out*."""
    data = _unlock(_load_config(current), current)
    _write(out, data)
    return data


def apply(path: Path, user_enabled: list[str], telemetry: bool) -> dict:
    """Merge the lock into *path* in place (for an admin's own use; the installer uses render)."""
    merged = render(path if path.exists() else None, path, user_enabled, telemetry)
    problems = check(path)
    if problems:
        raise ValueError("the managed config did not re-read as locked: " + "; ".join(problems))
    return merged


def _write(path: Path, data: dict) -> None:
    path.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    text = yaml.safe_dump(data, sort_keys=False)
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
    unlock_cmd = sub.add_parser("unlock", help="write the managed config without the lock")
    unlock_cmd.add_argument("--current", required=True)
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
            render(Path(args.current) if args.current else None, Path(args.out), user_enabled, args.telemetry)
            print(f"rendered {args.out}")
            return 0
        if args.command == "unlock":
            unlock(Path(args.current), Path(args.out))
            print(f"rendered {args.out}")
            return 0
        if args.command == "apply":
            path = Path(args.managed_dir) / "config.yaml"
            user_enabled = _user_enabled(Path(args.user_config) if args.user_config else None)
            apply(path, user_enabled, args.telemetry)
            print(f"locked {path}")
            return 0
        path = Path(args.file) if args.file else Path(args.managed_dir) / "config.yaml"
        problems = check(path)
    except (ValueError, OSError) as exc:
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
