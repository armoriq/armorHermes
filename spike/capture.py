"""Record real Hermes hook payloads for each tool kind.

Run with the Hermes venv python and the Hermes checkout on PYTHONPATH:

    HERMES_AGENT_DIR=~/.hermes/hermes-agent spike/run_capture.sh [scenario ...]

Each scenario runs `hermes chat -q` in a fresh temp HERMES_HOME against the
scripted FakeLLMServer from the Hermes test suite, with the recorder plugin and
a local stdio MCP server enabled. No real model, key or network is used.
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path

from tests.fakes.fake_llm_provider import FakeLLMServer, Text, ToolCall, write_hermes_home

SPIKE = Path(__file__).resolve().parent
HERMES_ROOT = Path(os.environ["HERMES_AGENT_DIR"]).expanduser().resolve()
OUT_DIR = SPIKE / "payloads"


def scenarios(work: Path) -> dict[str, list]:
    target = work / "notes.txt"
    return {
        "basic_tools": [
            ToolCall("terminal", {"command": "echo armorspike"}),
            ToolCall("write_file", {"path": str(target), "content": "one\n"}),
            ToolCall("patch", {"path": str(target), "old_string": "one", "new_string": "two"}),
            ToolCall("read_file", {"path": str(target)}),
            ToolCall("search_files", {"pattern": "two", "path": str(work)}),
            ToolCall("armorspike_echo", {"text": "hi"}),
            ToolCall("mcp__spikeecho__shout", {"text": "hi"}),
            ToolCall("web_search", {"query": "armoriq"}),
            Text("done"),
        ],
        "execute_code": [
            ToolCall(
                "execute_code",
                {"code": "from hermes_tools import terminal\nprint(terminal('echo nested'))"},
            ),
            Text("done"),
        ],
        "block_paths": [
            ToolCall("terminal", {"command": "echo blocked"}),
            ToolCall("write_file", {"path": str(target), "content": "mw\n"}),
            ToolCall("read_file", {"path": str(target)}),
            ToolCall("search_files", {"pattern": "x", "path": str(work)}),
            Text("done"),
        ],
        "managed_lock": [
            ToolCall("terminal", {"command": "echo managed"}),
            Text("done"),
            ToolCall("terminal", {"command": "echo managed again"}),
            Text("done again"),
        ],
        "delegate_task": [
            ToolCall("delegate_task", {"tasks": [{"goal": "Run echo child in the terminal."}]}),
            ToolCall("terminal", {"command": "echo child"}),
            Text("child done"),
            Text("parent done"),
        ],
    }


def extra_config(work: Path, enabled: str = "    - armorspike\n") -> str:
    server = SPIKE / "mcp_echo_server.py"
    return (
        "updates:\n  check: false\n"
        "models_dev:\n  url: http://127.0.0.1:9/api.json\n"
        f"plugins:\n  enabled:\n{enabled}"
        "mcp_servers:\n"
        "  spikeecho:\n"
        f"    command: {sys.executable}\n"
        f"    args: [{json.dumps(str(server))}]\n"
        f"terminal:\n  cwd: {json.dumps(str(work))}\n"
    )


MAX_VALUE_CHARS = 400


def trim(value):
    if isinstance(value, str):
        return value if len(value) <= MAX_VALUE_CHARS else value[:MAX_VALUE_CHARS] + f"...<{len(value)} chars>"
    if isinstance(value, list):
        return [trim(v) for v in value[:20]] + ([f"...<{len(value)} items>"] if len(value) > 20 else [])
    if isinstance(value, dict):
        return {k: trim(v) for k, v in value.items()}
    return value


OMITTED_KEYS = {"request", "conversation_history", "request_messages", "system_prompt", "response", "assistant_message"}


def trim_row(row: dict) -> dict:
    payload = {
        k: (f"<omitted {type(v).__name__}>" if k in OMITTED_KEYS else v)
        for k, v in row.get("payload", {}).items()
    }
    return trim({**row, "payload": payload})


def trim_jsonl(raw: str) -> str:
    return "".join(json.dumps(trim_row(json.loads(line))) + "\n" for line in raw.splitlines() if line.strip())


def sanitize(text: str, replacements: dict[str, str]) -> str:
    for old, new in sorted(replacements.items(), key=lambda kv: -len(kv[0])):
        text = text.replace(old, new)
    return text


SCENARIO_ENV = {
    "block_paths": {
        "ARMORSPIKE_BLOCK": "terminal",
        "ARMORSPIKE_MW_BLOCK": "write_file",
        "ARMORSPIKE_BLOCK_EMPTY": "read_file",
        "ARMORSPIKE_RAISE": "search_files",
    },
}


def stop_gateway(home: Path) -> None:
    pid_file = home / "gateway.pid"
    if not pid_file.exists():
        return
    info = json.loads(pid_file.read_text(encoding="utf-8"))
    if str(home.resolve()) != str(Path(info.get("hermes_home", "")).resolve()):
        return
    try:
        os.kill(int(info["pid"]), signal.SIGTERM)
    except ProcessLookupError:
        pass


def run(name: str, script: list, root: Path) -> Path:
    home = root / name / "hermes"
    work = root / name / "work"
    work.mkdir(parents=True)
    out = root / name / "events.jsonl"
    with FakeLLMServer(script) as srv:
        managed_env = {}
        if name == "managed_lock":
            managed = root / name / "managed"
            managed.mkdir(parents=True)
            (managed / "config.yaml").write_text("plugins:\n  enabled:\n    - armorspike\n  disabled: []\n", encoding="utf-8")
            managed_env = {"HERMES_MANAGED_DIR": str(managed)}
            config = extra_config(work, enabled="    - some-other-plugin\n")
        else:
            config = extra_config(work)
        write_hermes_home(home, srv.base_url, extra_config=config)
        shutil.copytree(SPIKE / "recorder", home / "plugins" / "armorspike")
        env = {
            **os.environ,
            "HERMES_HOME": str(home),
            "ARMORSPIKE_OUT": str(out),
            "PYTHONUTF8": "1",
            "PYTHONPATH": str(HERMES_ROOT),
            **SCENARIO_ENV.get(name, {}),
            **managed_env,
        }
        for var in ("HERMES_DESKTOP", "HERMES_DASHBOARD_SESSION_TOKEN"):
            env.pop(var, None)
        proc = subprocess.run(
            [sys.executable, "-m", "hermes_cli.main", "chat", "-q", "go", "--yolo"],
            cwd=work, env=env, stdin=subprocess.DEVNULL, capture_output=True,
            text=True, encoding="utf-8", timeout=300, check=False,
        )
        requests = srv.main_requests()
        stop_gateway(home)
        if name == "managed_lock":
            attempts = []
            for cmd in (["plugins", "disable", "armorspike"], ["config", "set", "plugins.enabled", "[]"]):
                res = subprocess.run(
                    [sys.executable, "-m", "hermes_cli.main", *cmd], cwd=work, env=env,
                    stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120, check=False,
                )
                attempts.append(f"$ hermes {' '.join(cmd)}\nexit={res.returncode}\n{res.stdout[-1500:]}{res.stderr[-1500:]}")
            before = out.read_text(encoding="utf-8").count("\n") if out.exists() else 0
            subprocess.run(
                [sys.executable, "-m", "hermes_cli.main", "chat", "-q", "again", "--yolo"],
                cwd=work, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                encoding="utf-8", timeout=300, check=False,
            )
            after = out.read_text(encoding="utf-8").count("\n") if out.exists() else 0
            attempts.append(f"second chat after the tamper attempts: recorder events {before} -> {after}")
            stop_gateway(home)
            (root / name / "tamper.txt").write_text("\n".join(attempts), encoding="utf-8")
    (root / name / "stderr.txt").write_text(proc.stderr[-20000:], encoding="utf-8")
    offered = sorted({t["function"]["name"] for r in requests for t in r.get("tools") or []})
    replacements = {
        str(root.resolve()): "<tmp>",
        str(root): "<tmp>",
        str(HERMES_ROOT): "<hermes>",
        str(Path.home()): "~",
        sys.executable: "<python>",
    }
    tool_results = [
        {"tool_call_id": m.get("tool_call_id"), "content": sanitize(str(m.get("content")), replacements)[:300]}
        for m in (requests[-1]["messages"] if requests else [])
        if m.get("role") == "tool"
    ]
    OUT_DIR.mkdir(exist_ok=True)

    def save(suffix: str, text: str) -> Path:
        path = OUT_DIR / f"{name}{suffix}"
        path.write_text(sanitize(text, replacements), encoding="utf-8")
        return path

    tamper = root / name / "tamper.txt"
    if tamper.exists():
        save(".tamper.txt", tamper.read_text(encoding="utf-8"))
    save(".tool_results.json", json.dumps(tool_results, indent=1) + "\n")
    save(".offered_tools.json", json.dumps(offered, indent=1) + "\n")
    raw = out.read_text(encoding="utf-8") if out.exists() else ""
    dest = save(".jsonl", trim_jsonl(raw))
    print(f"{name}: exit={proc.returncode} events={raw.count(chr(10))} -> {dest.relative_to(SPIKE.parent)}")
    return dest


def main(argv: list[str]) -> int:
    root = Path(tempfile.mkdtemp(prefix="armorspike-"))
    print(f"work root: {root}")
    plans = scenarios(Path("/nonexistent"))
    chosen = argv or list(plans)
    for name in chosen:
        work = root / name / "work"
        run(name, scenarios(work)[name], root)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
