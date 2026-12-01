import importlib.util
import json
from pathlib import Path

from armorhermes.client import DaemonNotRunning, DaemonUnavailable
from armorhermes.desktop_status import summary

REPO = Path(__file__).resolve().parents[1]
STATUS = "ArmorHermes service 0.1.0\nMode: Block\nSigned in: dev@acme.test (workspace org-1)\nPlan: none in this conversation"


class Client:
    def __init__(self, reply=None, error=None):
        self.reply, self.error, self.calls = reply, error, []

    def request(self, kind, body):
        self.calls.append((kind, body))
        if self.error:
            raise self.error
        return self.reply


def test_running_service_reports_its_mode_and_full_status():
    client = Client({"text": STATUS})
    out = summary(client, lambda: "enforce")
    assert out == {"state": "block", "label": "ArmorIQ: Block", "detail": STATUS}
    assert client.calls == [("command", {"text": "status", "ids": {"session_id": ""}})]


def test_monitor_modes_are_monitor():
    for mode in ("Quiet (monitor)", "Show in chat (monitor)", "Monitor (signed out)"):
        out = summary(Client({"text": f"x\nMode: {mode}\n"}), lambda: "monitor")
        assert out["state"] == "monitor" and out["label"] == f"ArmorIQ: {mode}"


def test_service_down_falls_back_to_the_posture():
    blocked = summary(Client(error=DaemonNotRunning("gone")), lambda: "enforce", DaemonNotRunning)
    assert blocked["state"] == "down" and "not running, changes are blocked" in blocked["label"]
    watching = summary(Client(error=DaemonNotRunning("gone")), lambda: "monitor", DaemonNotRunning)
    assert watching["state"] == "down" and "nothing is blocked" in watching["label"]


def test_a_reply_without_a_mode_line_is_unknown():
    assert summary(Client({"text": "hello"}), lambda: "monitor")["state"] == "unknown"
    assert summary(Client({}), lambda: "monitor")["state"] == "unknown"


def test_dashboard_manifest_declares_the_api_and_no_tab():
    manifest = json.loads((REPO / "armorhermes" / "dashboard" / "manifest.json").read_text())
    assert manifest["name"] == "armorhermes" and manifest["api"] == "plugin_api.py" and manifest["tab"]["hidden"] is True
    assert (REPO / "armorhermes" / "dashboard" / manifest["entry"]).is_file()


def test_plugin_api_loads_its_helpers_by_path_and_needs_fastapi(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("ARMORHERMES_SOCKET", raising=False)
    calls = []

    class Router:
        def get(self, path):
            calls.append(path)
            return lambda fn: fn

    fake = type("fastapi", (), {"APIRouter": Router})
    monkeypatch.setitem(__import__("sys").modules, "fastapi", fake)
    path = REPO / "armorhermes" / "dashboard" / "plugin_api.py"
    spec = importlib.util.spec_from_file_location("hermes_dashboard_plugin_armorhermes_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert calls == ["/status"]
    seen = {}

    class Client:
        def __init__(self, socket_path, key_path, reply_timeout):
            seen.update(socket=socket_path, key=key_path, timeout=reply_timeout)

        def request(self, kind, body):
            return {"text": "Mode: Block"}

    monkeypatch.setattr(module._client, "Client", Client)
    assert module.status()["state"] == "block"
    state = tmp_path / ".armoriq" / "armorhermes"
    assert seen == {"socket": state / "daemon.sock", "key": state / "daemon.key", "timeout": 3.0}


def test_a_service_that_answers_badly_is_not_called_not_running():
    out = summary(Client(error=DaemonUnavailable("reply is not signed by the service")), lambda: "enforce", DaemonNotRunning)
    assert out["state"] == "down" and "not answering correctly" in out["label"]
