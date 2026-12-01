"""Run real Hermes with ArmorHermes installed, a scripted model and a stub daemon.

Run with the Hermes venv python and the Hermes checkout first on sys.path. Prints one JSON
object: what the model saw for each tool call and what the stub daemon received.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from tests.fakes.fake_llm_provider import FakeLLMServer, Text, ToolCall, write_hermes_home

REPO = Path(sys.argv[1]).resolve()
HERMES_ROOT = Path(sys.argv[2]).resolve()
SCENARIO = sys.argv[3]


class StubDaemon:
    def __init__(self, path: Path, key_file: Path) -> None:
        self.requests: list[dict] = []
        self.key = os.urandom(32)
        key_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        key_file.write_text(self.key.hex())
        key_file.chmod(0o600)
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(str(path))
        self.server.listen(16)
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self) -> None:
        while True:
            try:
                conn, _ = self.server.accept()
            except OSError:
                return
            threading.Thread(target=self.answer, args=(conn,), daemon=True).start()

    def answer(self, conn: socket.socket) -> None:
        with conn:
            data = b""
            while not data.endswith(b"\n"):
                chunk = conn.recv(65536)
                if not chunk:
                    return
                data += chunk
            request = json.loads(data)
            self.requests.append(request)
            body = json.dumps(self.reply(request))
            mac = hmac.new(self.key, f"{request['id']}\n{body}".encode(), hashlib.sha256).hexdigest()
            reply = {"v": 1, "id": request["id"], "body": body, "mac": mac}
            conn.sendall((json.dumps(reply) + "\n").encode())

    def reply(self, request: dict) -> dict:
        kind = request["kind"]
        if kind == "decide":
            command = str(request.get("args", {}).get("command", ""))
            if command.startswith("rm "):
                return {"verdict": "deny", "message": "ArmorIQ: rm is not in your registered plan."}
            return {"verdict": "allow"}
        if kind == "register_plan":
            return {"ok": True, "text": "Plan registered: 2 steps."}
        if kind == "banner":
            return {"text": "ArmorIQ: Block mode (stub)."}
        return {"ok": True, "text": "ok"}


def script(home: Path) -> list:
    return [
        ToolCall("armoriq_register_intent_plan", {"goal": "demo", "steps": [{"action": "terminal"}]}),
        ToolCall("terminal", {"command": "echo armor-ok"}),
        ToolCall("terminal", {"command": "rm notes.txt"}),
        ToolCall("write_file", {"path": str(home / ".armoriq" / "x.json"), "content": "{}"}),
        ToolCall("read_file", {"path": str(home / "readme.txt")}),
        Text("done"),
    ]


def stop_gateway(hermes_home: Path) -> None:
    pid_file = hermes_home / "gateway.pid"
    if pid_file.exists():
        info = json.loads(pid_file.read_text(encoding="utf-8"))
        if Path(info.get("hermes_home", "")).resolve() == hermes_home.resolve():
            pid = int(info["pid"])
            try:
                os.kill(pid, signal.SIGTERM)
                for _ in range(100):
                    os.kill(pid, 0)
                    time.sleep(0.05)
            except ProcessLookupError:
                pass


def main() -> None:
    root = Path(tempfile.mkdtemp(prefix="armorhermes-e2e-", dir="/tmp"))
    home = root / "home"
    hermes_home = root / "hermes"
    work = root / "work"
    for path in (home, work):
        path.mkdir(parents=True)
    (home / "readme.txt").write_text("hello\n", encoding="utf-8")
    sock = root / "d.sock"
    daemon = StubDaemon(sock, home / ".armoriq" / "armorhermes" / "daemon.key") if SCENARIO == "daemon" else None
    if SCENARIO == "enforce_no_daemon":
        state = home / ".armoriq" / "armorhermes"
        state.mkdir(parents=True)
        (state / "posture.json").write_text(json.dumps({"mode": "enforce", "signed_in": True}), encoding="utf-8")
    with FakeLLMServer(script(home)) as srv:
        write_hermes_home(
            hermes_home,
            srv.base_url,
            extra_config="updates:\n  check: false\nmodels_dev:\n  url: http://127.0.0.1:9/api.json\n"
            "plugins:\n  enabled:\n    - armorhermes\n",
        )
        shutil.copytree(REPO / "armorhermes", hermes_home / "plugins" / "armorhermes")
        env = {
            **os.environ,
            "HOME": str(home),
            "HERMES_HOME": str(hermes_home),
            "ARMORHERMES_SOCKET": str(sock),
            "PYTHONUTF8": "1",
            "PYTHONPATH": str(HERMES_ROOT),
        }
        proc = subprocess.run(
            [sys.executable, "-m", "hermes_cli.main", "chat", "-q", "go", "--yolo"],
            cwd=work,
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=300,
            check=False,
        )
        requests = srv.main_requests()
        stop_gateway(hermes_home)
    results = [
        {"tool_call_id": m.get("tool_call_id"), "content": str(m.get("content"))}
        for m in (requests[-1]["messages"] if requests else [])
        if m.get("role") == "tool"
    ]
    print(
        json.dumps(
            {
                "exit": proc.returncode,
                "stderr_tail": proc.stderr[-1500:],
                "results": results,
                "daemon": [
                    {"kind": r["kind"], "tool": r.get("tool"), "event": r.get("event")}
                    for r in (daemon.requests if daemon else [])
                ],
                "file_written": (home / ".armoriq" / "x.json").exists(),
            }
        )
    )
    shutil.rmtree(root, ignore_errors=True)


main()
