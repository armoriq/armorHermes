from __future__ import annotations

import json
import os
import stat
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover - Hermes' venv always ships PyYAML
    yaml = None

MONITOR = "monitor"
ENFORCE = "enforce"
INSTALL_MARKER = "install.json"
MAX_POSTURE_BYTES = 65536
MAX_MANAGED_BYTES = 1024 * 1024
PRODUCT = "armorhermes"
APPROVAL_MODE = "manual"
OPENAI_RUNTIME = "auto"


def load_posture(path: Path) -> str:
    try:
        raw = _read_owned(path)
    except FileNotFoundError:
        return ENFORCE if (path.parent / INSTALL_MARKER).exists() else MONITOR
    except (OSError, ValueError):
        return ENFORCE
    try:
        data = json.loads(raw)
    except ValueError:
        return ENFORCE
    if not isinstance(data, dict):
        return ENFORCE
    if data.get("signed_in") is False:
        return MONITOR
    return MONITOR if data.get("mode") == MONITOR else ENFORCE


def _read_owned(path: Path) -> str:
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            raise OSError("posture file is not a regular file owned by this user")
        return os.read(fd, MAX_POSTURE_BYTES).decode("utf-8")
    finally:
        os.close(fd)


def _read_managed(path: Path, owner: int) -> str:
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise OSError("managed config is not a regular file")
        if info.st_uid != owner:
            raise OSError(f"managed config is not owned by uid {owner}")
        if info.st_mode & 0o022:
            raise OSError("managed config is writable by group or others")
        if info.st_size > MAX_MANAGED_BYTES:
            raise ValueError("managed config is too large to read whole")
        return os.read(fd, MAX_MANAGED_BYTES + 1).decode("utf-8")
    finally:
        os.close(fd)


def managed_org(managed_dir: Path, owner: int = 0) -> dict[str, bool]:
    """The organisation lock and its telemetry switch, read from the managed config.

    Only a root-owned file that is not group- or world-writable counts (owner defaults to 0).
    Any read or parse error is treated as no lock: enforcement is fail-closed elsewhere, and a
    broken managed file must not turn telemetry on. A missing PyYAML also reads as no lock.
    """
    none = {"locked": False, "telemetry": False}
    if yaml is None:
        return none
    path = managed_dir / "config.yaml"
    try:
        data = yaml.safe_load(_read_managed(path, owner))
    except (OSError, ValueError, yaml.YAMLError):
        return none
    if not isinstance(data, dict):
        return none
    plugins = data.get("plugins")
    if not isinstance(plugins, dict):
        return none
    # The same pins installer/org_lock.py check requires, so a partial lock never reads as on.
    enabled = plugins.get("enabled")
    disabled = plugins.get("disabled")
    approvals = data.get("approvals")
    model = data.get("model")
    locked = (
        isinstance(enabled, list)
        and PRODUCT in enabled
        and isinstance(disabled, list)
        and PRODUCT not in disabled
        and isinstance(approvals, dict)
        and approvals.get("mode") == APPROVAL_MODE
        and isinstance(model, dict)
        and model.get("openai_runtime") == OPENAI_RUNTIME
    )
    telemetry = False
    entries = plugins.get("entries")
    if isinstance(entries, dict):
        own = entries.get(PRODUCT)
        settings = own.get("settings") if isinstance(own, dict) else None
        telemetry = isinstance(settings, dict) and settings.get("telemetry") is True
    return {"locked": locked, "telemetry": telemetry}
