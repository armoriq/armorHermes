import json
import os
import shutil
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


SERVICE = REPO / "service" / "dist" / "armorhermes-service"


@pytest.fixture(scope="module")
def with_daemon():
    return drive("daemon")


@pytest.fixture(scope="module")
def with_service():
    bun = shutil.which("bun")
    if bun is None or shutil.which("node") is None:
        pytest.skip("needs bun to build the service and Node 22+ to run it")
    subprocess.run([bun, "install", "--silent"], cwd=REPO / "service", check=True, capture_output=True)
    subprocess.run([bun, "run", "build"], cwd=REPO / "service", check=True, capture_output=True)
    return drive("service")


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


def test_service_records_a_plan_locally_while_signed_out(with_service):
    assert "recorded locally" in contents(with_service)[0], with_service["service_log"]


def test_service_lets_an_allowed_call_run(with_service):
    assert "armor-ok" in contents(with_service)[1]


def test_service_local_policy_denies_rm(with_service):
    assert "ArmorIQ blocked this call [policy_forbid]" in contents(with_service)[2]
    assert "no-rm" in contents(with_service)[2]


def test_service_and_guard_keep_armoriq_closed(with_service):
    assert "ArmorIQ blocked this call" in contents(with_service)[3]
    assert not with_service["file_written"]


def test_service_lets_reads_run(with_service):
    assert "hello" in contents(with_service)[4]


def test_service_publishes_its_posture(with_service):
    assert with_service["posture"] == {"mode": "monitor", "signed_in": False}
