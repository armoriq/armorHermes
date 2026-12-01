from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path
from types import ModuleType

from fastapi import APIRouter

PLUGIN_DIR = Path(__file__).resolve().parent.parent
router = APIRouter()


def _load(name: str) -> ModuleType:
    full = f"armorhermes_dashboard_{name}"
    spec = importlib.util.spec_from_file_location(full, PLUGIN_DIR / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[full] = module
    spec.loader.exec_module(module)
    return module


_client, _posture, _status = _load("client"), _load("posture"), _load("desktop_status")


@router.get("/status")
def status() -> dict:
    state = Path(os.environ.get("HOME") or Path.home()) / ".armoriq" / "armorhermes"
    socket_path = Path(os.environ.get("ARMORHERMES_SOCKET") or state / "daemon.sock")
    client = _client.Client(socket_path, key_path=state / "daemon.key", reply_timeout=3.0)
    return _status.summary(client, lambda: _posture.load_posture(state / "posture.json"))
