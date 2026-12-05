"""Tests for installer/org_lock.py.

Runs under pytest where PyYAML is available (skipped when it is not), and directly as
`~/.hermes/hermes-agent/venv/bin/python installer/test/test_org_lock.py` with the Hermes venv.
"""
from __future__ import annotations

import stat
import sys
import tempfile
import unittest
from pathlib import Path

try:
    import yaml  # noqa: F401
except ImportError:  # pragma: no cover - the project venv has no PyYAML
    try:
        import pytest
    except ImportError:
        print("skip: PyYAML is not available")
        raise SystemExit(0)
    pytest.skip("PyYAML is required for the org-lock tests", allow_module_level=True)

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import org_lock


def read(path: Path) -> dict:
    import yaml

    return yaml.safe_load(path.read_text(encoding="utf-8"))


class OrgLockTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.managed = Path(self.tmp.name) / "hermes"
        self.path = self.managed / "config.yaml"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_new_file_pins_both_lists_approvals_and_the_runtime(self) -> None:
        merged = org_lock.apply(self.path, ["terminal-tools"], telemetry=False)
        self.assertEqual(merged["plugins"]["enabled"], ["terminal-tools", "armorhermes"])
        self.assertEqual(merged["plugins"]["disabled"], [])
        self.assertEqual(merged["approvals"]["mode"], "manual")
        self.assertEqual(merged["model"]["openai_runtime"], "auto")
        self.assertNotIn("entries", merged["plugins"])
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o644)
        self.assertEqual(org_lock.check(self.path), [])

    def test_existing_file_keeps_its_other_keys_and_plugins(self) -> None:
        self.managed.mkdir(parents=True)
        self.path.write_text(
            "model:\n  provider: openai\n  default: gpt-5.4\n"
            "plugins:\n  enabled:\n    - pinned-by-it\n  entries:\n    other:\n      settings:\n        a: 1\n"
            "custom:\n  keep: me\n",
            encoding="utf-8",
        )
        org_lock.apply(self.path, ["terminal-tools", "armorhermes"], telemetry=False)
        data = read(self.path)
        self.assertEqual(data["model"]["provider"], "openai")
        self.assertEqual(data["model"]["default"], "gpt-5.4")
        self.assertEqual(data["model"]["openai_runtime"], "auto")
        self.assertEqual(data["plugins"]["enabled"], ["pinned-by-it", "terminal-tools", "armorhermes"])
        self.assertEqual(data["plugins"]["entries"]["other"], {"settings": {"a": 1}})
        self.assertEqual(data["custom"], {"keep": "me"})

    def test_malformed_file_is_refused_and_left_untouched(self) -> None:
        self.managed.mkdir(parents=True)
        bad = b"plugins: [unclosed\n"
        self.path.write_bytes(bad)
        with self.assertRaises(ValueError):
            org_lock.apply(self.path, [], telemetry=False)
        self.assertEqual(self.path.read_bytes(), bad)

    def test_a_wrong_shape_is_refused_rather_than_clobbered(self) -> None:
        self.managed.mkdir(parents=True)
        self.path.write_text("model: gpt-5.4\nplugins:\n  enabled: armorhermes\n", encoding="utf-8")
        before = self.path.read_text(encoding="utf-8")
        with self.assertRaises(ValueError):
            org_lock.apply(self.path, [], telemetry=False)
        self.assertEqual(self.path.read_text(encoding="utf-8"), before)

    def test_armorhermes_is_added_once(self) -> None:
        org_lock.apply(self.path, ["armorhermes", "x"], telemetry=False)
        org_lock.apply(self.path, ["armorhermes", "x"], telemetry=False)
        self.assertEqual(read(self.path)["plugins"]["enabled"], ["armorhermes", "x"])

    def test_org_telemetry_follows_the_last_apply(self) -> None:
        org_lock.apply(self.path, [], telemetry=True)
        self.assertIs(read(self.path)["plugins"]["entries"]["armorhermes"]["settings"]["telemetry"], True)
        org_lock.apply(self.path, [], telemetry=False)
        self.assertNotIn("telemetry", read(self.path)["plugins"]["entries"]["armorhermes"]["settings"])

    def test_the_admins_disabled_list_is_kept_without_armorhermes(self) -> None:
        self.managed.mkdir(parents=True)
        self.path.write_text("plugins:\n  disabled:\n    - evilplugin\n    - armorhermes\n", encoding="utf-8")
        org_lock.apply(self.path, [], telemetry=False)
        self.assertEqual(read(self.path)["plugins"]["disabled"], ["evilplugin"])
        self.assertEqual(org_lock.check(self.path), [])

    def test_render_writes_the_lock_to_another_file_and_leaves_the_current_one(self) -> None:
        self.managed.mkdir(parents=True)
        self.path.write_text("custom: 1\n", encoding="utf-8")
        out = Path(self.tmp.name) / "out.yaml"
        org_lock.render(self.path, out, ["x"], telemetry=False)
        self.assertEqual(self.path.read_text(encoding="utf-8"), "custom: 1\n")
        self.assertEqual(org_lock.check(out), [])
        self.assertEqual(read(out)["custom"], 1)

    def test_unlock_takes_armorhermes_out_and_keeps_the_rest(self) -> None:
        org_lock.apply(self.path, ["x"], telemetry=True)
        out = Path(self.tmp.name) / "out.yaml"
        org_lock.unlock(self.path, out)
        data = read(out)
        self.assertEqual(data["plugins"]["enabled"], ["x"])
        self.assertNotIn("telemetry", data["plugins"]["entries"]["armorhermes"]["settings"])
        self.assertEqual(data["approvals"]["mode"], "manual")
        self.assertTrue(org_lock.check(out))

    def test_the_cli_renders_checks_and_unlocks_files(self) -> None:
        out = Path(self.tmp.name) / "out.yaml"
        self.assertEqual(org_lock.main(["render", "--out", str(out), "--telemetry"]), 0)
        self.assertEqual(org_lock.main(["check", "--file", str(out)]), 0)
        free = Path(self.tmp.name) / "free.yaml"
        self.assertEqual(org_lock.main(["unlock", "--current", str(out), "--out", str(free)]), 0)
        self.assertEqual(org_lock.main(["check", "--file", str(free)]), 1)

    def test_unlock_with_the_record_takes_out_a_lock_that_made_a_new_file(self) -> None:
        out, record, free = (Path(self.tmp.name) / name for name in ("out.yaml", "lock.json", "free.yaml"))
        org_lock.render(None, out, ["seeded"], telemetry=True, record_out=record, new_dir=True)
        data = org_lock.unlock(out, free, record=record)
        self.assertEqual(data, {})
        self.assertEqual(org_lock.removes(data, record), ["file", "dir"])

    def test_unlock_with_the_record_puts_back_the_admins_values(self) -> None:
        self.managed.mkdir(parents=True)
        self.path.write_text(
            "plugins:\n  enabled:\n    - a\n  disabled:\n    - x\napprovals:\n  mode: smart\ncustom: 1\n", encoding="utf-8"
        )
        out, record, free = (Path(self.tmp.name) / name for name in ("out.yaml", "lock.json", "free.yaml"))
        org_lock.render(self.path, out, ["seeded"], telemetry=False, record_out=record)
        data = org_lock.unlock(out, free, record=record)
        self.assertEqual(data, {"plugins": {"enabled": ["a"], "disabled": ["x"]}, "approvals": {"mode": "smart"}, "custom": 1})
        self.assertEqual(org_lock.removes(data, record), [])

    def test_a_value_the_admin_changed_after_the_lock_is_kept(self) -> None:
        out, record, free = (Path(self.tmp.name) / name for name in ("out.yaml", "lock.json", "free.yaml"))
        org_lock.render(None, out, [], telemetry=False, record_out=record)
        out.write_text(out.read_text(encoding="utf-8").replace("mode: manual", "mode: smart"), encoding="utf-8")
        data = org_lock.unlock(out, free, record=record)
        self.assertEqual(data, {"approvals": {"mode": "smart"}})

    def test_a_second_lock_keeps_what_was_there_before_the_first(self) -> None:
        self.managed.mkdir(parents=True)
        self.path.write_text("approvals:\n  mode: smart\n", encoding="utf-8")
        first, second, free = (Path(self.tmp.name) / name for name in ("first.yaml", "second.yaml", "free.yaml"))
        record1, record2 = Path(self.tmp.name) / "lock1.json", Path(self.tmp.name) / "lock2.json"
        org_lock.render(self.path, first, ["a"], telemetry=True, record_out=record1)
        org_lock.render(first, second, ["a", "b"], telemetry=False, record=record1, record_out=record2)
        self.assertEqual(org_lock.unlock(second, free, record=record2), {"approvals": {"mode": "smart"}})

    def test_unlock_without_a_record_adds_no_enabled_list(self) -> None:
        self.managed.mkdir(parents=True)
        self.path.write_text("plugins:\n  disabled: []\n", encoding="utf-8")
        data = org_lock.unlock(self.path, Path(self.tmp.name) / "free.yaml")
        self.assertNotIn("enabled", data["plugins"])

    def test_the_cli_says_when_the_file_and_folder_go(self) -> None:
        out, record, free = (Path(self.tmp.name) / name for name in ("out.yaml", "lock.json", "free.yaml"))
        self.assertEqual(org_lock.main(["render", "--out", str(out), "--record-out", str(record), "--new-dir"]), 0)
        import contextlib
        import io

        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            self.assertEqual(org_lock.main(["unlock", "--current", str(out), "--record", str(record), "--out", str(free)]), 0)
        self.assertIn("remove: file dir", buffer.getvalue())

    def test_a_relock_takes_the_admins_change_since_the_last_lock_as_the_value_to_restore(self) -> None:
        self.managed.mkdir(parents=True)
        self.path.write_text("approvals:\n  mode: 'off'\n", encoding="utf-8")
        first, second, free = (Path(self.tmp.name) / name for name in ("first.yaml", "second.yaml", "free.yaml"))
        record1, record2 = Path(self.tmp.name) / "lock1.json", Path(self.tmp.name) / "lock2.json"
        org_lock.render(self.path, first, [], telemetry=False, record_out=record1)
        first.write_text(first.read_text(encoding="utf-8").replace("mode: manual", "mode: smart"), encoding="utf-8")
        org_lock.render(first, second, [], telemetry=False, record=record1, record_out=record2)
        self.assertEqual(org_lock.unlock(second, free, record=record2), {"approvals": {"mode": "smart"}})

    def test_the_admins_telemetry_setting_comes_back(self) -> None:
        self.managed.mkdir(parents=True)
        self.path.write_text("plugins:\n  entries:\n    armorhermes:\n      settings:\n        telemetry: true\n", encoding="utf-8")
        out, record, free = (Path(self.tmp.name) / name for name in ("out.yaml", "lock.json", "free.yaml"))
        org_lock.render(self.path, out, [], telemetry=False, record_out=record)
        self.assertNotIn("telemetry", read(out)["plugins"]["entries"]["armorhermes"]["settings"])
        self.assertEqual(org_lock.unlock(out, free, record=record), read(self.path))

    def test_a_null_enabled_list_comes_back_as_it_was(self) -> None:
        self.managed.mkdir(parents=True)
        self.path.write_text("plugins:\n  enabled:\n", encoding="utf-8")
        out, record, free = (Path(self.tmp.name) / name for name in ("out.yaml", "lock.json", "free.yaml"))
        org_lock.render(self.path, out, [], telemetry=False, record_out=record)
        self.assertEqual(org_lock.unlock(out, free, record=record), {"plugins": {"enabled": None}})

    def test_a_malformed_record_is_refused_with_a_clear_error(self) -> None:
        out = Path(self.tmp.name) / "out.yaml"
        org_lock.render(None, out, [], telemetry=False)
        record = Path(self.tmp.name) / "lock.json"
        for text in ('{"version": 1}', '{"version": 1, "file": true, "new_dir": false, "sections": [], "before": {}, "after": []}', "[]"):
            record.write_text(text, encoding="utf-8")
            with self.assertRaises(ValueError, msg=text) as caught:
                org_lock.unlock(out, Path(self.tmp.name) / "free.yaml", record=record)
            self.assertIn(str(record), str(caught.exception))

    def test_a_lock_into_an_existing_folder_removes_only_the_file(self) -> None:
        out, record, free = (Path(self.tmp.name) / name for name in ("out.yaml", "lock.json", "free.yaml"))
        org_lock.render(None, out, [], telemetry=False, record_out=record, new_dir=False)
        self.assertEqual(org_lock.removes(org_lock.unlock(out, free, record=record), record), ["file"])

    def test_the_cli_names_each_key_it_puts_back(self) -> None:
        import contextlib
        import io

        self.managed.mkdir(parents=True)
        self.path.write_text("approvals:\n  mode: smart\n", encoding="utf-8")
        out, record, free = (Path(self.tmp.name) / name for name in ("out.yaml", "lock.json", "free.yaml"))
        org_lock.render(self.path, out, [], telemetry=False, record_out=record)
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            org_lock.main(["unlock", "--current", str(out), "--record", str(record), "--out", str(free)])
        self.assertIn("restored approvals.mode", buffer.getvalue())
        self.assertIn("removed model.openai_runtime", buffer.getvalue())

    def test_check_reports_each_missing_pin(self) -> None:
        self.assertEqual(len(org_lock.check(self.path)), 1)
        self.managed.mkdir(parents=True)
        self.path.write_text("plugins:\n  enabled: []\n  disabled:\n    - armorhermes\napprovals:\n  mode: off\nmodel:\n  openai_runtime: codex_app_server\n", encoding="utf-8")
        problems = org_lock.check(self.path)
        text = "\n".join(problems)
        self.assertIn("armorhermes", text)
        self.assertIn("disabled must not list", text)
        self.assertIn("approvals.mode", text)
        self.assertIn("openai_runtime", text)
        self.assertEqual(len(problems), 4)


if __name__ == "__main__":
    unittest.main()
