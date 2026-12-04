"""Merge an organization lock into Hermes' root-owned managed config.

Run with the Hermes venv Python (it has PyYAML) under sudo:

    sudo <hermes-venv>/bin/python org_lock.py apply --managed-dir /etc/hermes \
        --user-config /home/alice/.hermes/config.yaml [--telemetry]
    <hermes-venv>/bin/python org_lock.py check --managed-dir /etc/hermes

The lock pins both plugin lists (a pinned enabled list and an empty disabled list: F5 in
spike/FINDINGS.md), approvals.mode: manual, and model.openai_runtime: auto (Hermes' own runtime,
not the Codex app-server, whose tool calls the plugin never sees). Other keys are kept. A file that
does not parse, or a key with the wrong shape, is refused and left untouched.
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


def _merge(data: dict, path: Path, user_enabled: list[str], telemetry: bool | None) -> dict:
    plugins = _section(data, "plugins", path)
    merged: list[str] = []
    for name in [*_enabled(plugins, path), *user_enabled, PRODUCT]:
        if name not in merged:
            merged.append(name)
    plugins["enabled"] = merged
    # Both lists must be pinned: a pinned enabled list stops `plugins disable` from unloading the
    # plugin, and an empty disabled list stops the user from adding it back to disabled.
    plugins["disabled"] = []

    approvals = _section(data, "approvals", path)
    approvals["mode"] = APPROVAL_MODE

    model = _section(data, "model", path)
    model["openai_runtime"] = OPENAI_RUNTIME

    if telemetry:
        entries = _section(plugins, "entries", path)
        own = _section(entries, PRODUCT, path)
        settings = _section(own, "settings", path)
        settings["telemetry"] = True

    return data


def apply(path: Path, user_enabled: list[str], telemetry: bool | None) -> dict:
    """Merge the lock into *path* and write it atomically as root-owned 0644."""
    data = _load_config(path)
    merged = _merge(data, path, user_enabled, telemetry)
    path.parent.mkdir(parents=True, exist_ok=True)
    text = yaml.safe_dump(merged, sort_keys=False)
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
    problems = check(path)
    if problems:
        raise ValueError("the managed config did not re-read as locked: " + "; ".join(problems))
    return merged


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
    if plugins.get("disabled") != []:
        problems.append(f"{path}: plugins.disabled must be an empty list")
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
    apply_cmd = sub.add_parser("apply", help="merge the lock into the managed config")
    apply_cmd.add_argument("--managed-dir", required=True)
    apply_cmd.add_argument("--user-config")
    apply_cmd.add_argument("--telemetry", action="store_true")
    check_cmd = sub.add_parser("check", help="report what is missing from the lock")
    check_cmd.add_argument("--managed-dir", required=True)
    args = parser.parse_args(argv)

    path = Path(args.managed_dir) / "config.yaml"
    try:
        if args.command == "apply":
            user_enabled = _user_enabled(Path(args.user_config) if args.user_config else None)
            apply(path, user_enabled, True if args.telemetry else None)
            print(f"locked {path}")
            return 0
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
