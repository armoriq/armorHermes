import json
import os
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
HERMES = Path(os.environ.get("HERMES_AGENT_DIR", Path.home() / ".hermes" / "hermes-agent")).expanduser()
HERMES_PYTHON = HERMES / "venv" / "bin" / "python"

pytestmark = [
    pytest.mark.e2e,
    pytest.mark.skipif(not HERMES_PYTHON.exists(), reason="needs a local Hermes checkout"),
]


def drive(scenario):
    runner = "import runpy, sys\nsys.path.insert(0, sys.argv[2])\nrunpy.run_path(sys.argv[4], run_name='__main__')\n"
    driver = REPO / "tests" / "integration" / "hermes_driver.py"
    proc = subprocess.run(
        [str(HERMES_PYTHON), "-I", "-c", runner, str(REPO), str(HERMES), scenario, str(driver)],
        capture_output=True,
        text=True,
        timeout=600,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr[-3000:]
    out = json.loads(proc.stdout.strip().splitlines()[-1])
    assert out["exit"] == 0, out["stderr_tail"]
    return out


@pytest.fixture(scope="module")
def with_daemon():
    return drive("daemon")


def contents(out):
    return [r["content"] for r in out["results"]]


def test_plan_tool_reaches_the_daemon(with_daemon):
    assert "Plan registered: 2 steps." in contents(with_daemon)[0]
    assert {"kind": "register_plan", "tool": None, "event": None} in with_daemon["daemon"]


def test_allowed_call_runs(with_daemon):
    assert "armor-ok" in contents(with_daemon)[1]


def test_daemon_deny_reaches_the_model(with_daemon):
    assert "rm is not in your registered plan" in contents(with_daemon)[2]


def test_guard_blocks_writes_to_armoriq_before_the_daemon(with_daemon):
    assert "ArmorIQ blocked this call" in contents(with_daemon)[3]
    assert not with_daemon["file_written"]
    decided = [r["tool"] for r in with_daemon["daemon"] if r["kind"] == "decide"]
    assert "write_file" not in decided


def test_daemon_is_asked_once_per_call(with_daemon):
    decided = [r["tool"] for r in with_daemon["daemon"] if r["kind"] == "decide"]
    assert decided.count("terminal") == 2


def test_banner_and_events_reach_the_daemon(with_daemon):
    kinds = {r["kind"] for r in with_daemon["daemon"]}
    events = {r["event"] for r in with_daemon["daemon"] if r["kind"] == "event"}
    assert "banner" in kinds
    assert {"post_tool_call", "post_api_request"} <= events


def test_enforce_without_daemon_blocks_changes_but_not_reads():
    out = drive("enforce_no_daemon")
    texts = contents(out)
    assert "local ArmorIQ service is not answering" in texts[1]
    assert "hello" in texts[4]


def test_fresh_install_without_daemon_is_monitor():
    out = drive("monitor_no_daemon")
    assert "armor-ok" in contents(out)[1]
