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
