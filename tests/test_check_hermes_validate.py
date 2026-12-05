import importlib.util
import json
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "check-hermes-validate.py"
spec = importlib.util.spec_from_file_location("check_hermes_validate", SCRIPT)
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


def report(ok=True, scan="safe"):
    checks = [{"name": "manifest", "ok": True, "detail": ""}]
    if scan is not None:
        checks.append({"name": "security scan", "ok": True, "detail": scan})
    return {"ok": ok, "checks": checks, "warnings": []}


def run(tmp_path, data):
    path = tmp_path / "validate.json"
    path.write_text(json.dumps(data), encoding="utf-8")
    return check.main(["check", str(path)])


def test_a_safe_scan_passes(tmp_path):
    assert run(tmp_path, report()) == 0


def test_a_caution_scan_fails_although_validate_says_ok(tmp_path):
    assert run(tmp_path, report(scan="caution")) == 1


def test_a_failed_validate_fails(tmp_path):
    data = report(ok=False)
    data["checks"][0]["ok"] = False
    assert run(tmp_path, data) == 1


def test_a_report_without_a_scan_fails(tmp_path):
    assert run(tmp_path, report(scan=None)) == 1


def test_an_unreadable_report_fails(tmp_path):
    (tmp_path / "validate.json").write_text("not json", encoding="utf-8")
    assert check.main(["check", str(tmp_path / "validate.json")]) == 1


FIXTURES = Path(__file__).resolve().parent / "fixtures"


def test_real_hermes_output_for_this_plugin_passes():
    assert check.main(["check", str(FIXTURES / "hermes-validate-safe.json")]) == 0


def test_real_hermes_output_for_a_planted_curl_pipe_shell_fails():
    assert check.main(["check", str(FIXTURES / "hermes-validate-caution.json")]) == 1


def test_every_security_scan_must_be_safe(tmp_path):
    data = report()
    data["checks"].append({"name": "security scan", "ok": True, "detail": "caution"})
    assert run(tmp_path, data) == 1


def test_a_report_that_is_not_an_object_fails(tmp_path):
    assert run(tmp_path, []) == 1


def test_wrong_arguments_print_usage_and_exit_2():
    assert check.main(["check"]) == 2
