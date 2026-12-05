import json
import os

import pytest

from armorhermes.posture import load_posture, managed_org


def write(path, data):
    path.write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")
    return path


def test_missing_file_means_monitor_on_a_fresh_install(tmp_path):
    assert load_posture(tmp_path / "posture.json") == "monitor"


def test_missing_file_after_install_means_enforce(tmp_path):
    (tmp_path / "install.json").write_text("{}")
    assert load_posture(tmp_path / "posture.json") == "enforce"


def test_symlinked_posture_file_means_enforce(tmp_path):
    target = write(tmp_path / "elsewhere.json", {"mode": "monitor", "signed_in": True})
    (tmp_path / "posture.json").symlink_to(target)
    assert load_posture(tmp_path / "posture.json") == "enforce"


def test_non_utf8_posture_file_means_enforce(tmp_path):
    path = tmp_path / "posture.json"
    path.write_bytes(b"\xff\xfe\x00")
    assert load_posture(path) == "enforce"


@pytest.mark.parametrize(
    ("data", "expected"),
    [
        ({"mode": "enforce", "signed_in": True}, "enforce"),
        ({"mode": "monitor", "signed_in": True}, "monitor"),
        ({"mode": "enforce", "signed_in": False}, "monitor"),
        ({"mode": "unknown", "signed_in": True}, "enforce"),
        ({"signed_in": True}, "enforce"),
        ("{not json", "enforce"),
        ("[]", "enforce"),
    ],
)
def test_posture_file(tmp_path, data, expected):
    assert load_posture(write(tmp_path / "posture.json", data)) == expected


def test_unreadable_file_means_enforce(tmp_path):
    path = tmp_path / "posture.json"
    path.mkdir()
    assert load_posture(path) == "enforce"


def test_a_fifo_posture_file_does_not_hang(tmp_path):
    import os

    path = tmp_path / "posture.json"
    os.mkfifo(path, 0o600)
    assert load_posture(path) == "enforce"


LOCK = "approvals:\n  mode: manual\nmodel:\n  openai_runtime: auto\n"


def test_managed_org_reads_a_root_owned_lock(tmp_path):
    pytest.importorskip("yaml")
    (tmp_path / "config.yaml").write_text(
        LOCK + "plugins:\n  enabled:\n    - armorhermes\n  disabled:\n    - evilplugin\n"
        "  entries:\n    armorhermes:\n      settings:\n        telemetry: true\n",
        encoding="utf-8",
    )
    assert managed_org(tmp_path, owner=os.getuid()) == {"locked": True, "telemetry": True}


def test_managed_org_ignores_a_file_not_owned_by_the_expected_uid(tmp_path):
    pytest.importorskip("yaml")
    (tmp_path / "config.yaml").write_text("plugins:\n  enabled:\n    - armorhermes\n  disabled: []\n", encoding="utf-8")
    assert managed_org(tmp_path, owner=0) == {"locked": False, "telemetry": False}


def test_managed_org_ignores_a_world_writable_file(tmp_path):
    pytest.importorskip("yaml")
    path = tmp_path / "config.yaml"
    path.write_text("plugins:\n  enabled:\n    - armorhermes\n  disabled: []\n", encoding="utf-8")
    path.chmod(0o666)
    assert managed_org(tmp_path, owner=os.getuid()) == {"locked": False, "telemetry": False}


def test_managed_org_ignores_a_symlink(tmp_path):
    pytest.importorskip("yaml")
    target = tmp_path / "elsewhere.yaml"
    target.write_text("plugins:\n  enabled:\n    - armorhermes\n  disabled: []\n", encoding="utf-8")
    (tmp_path / "config.yaml").symlink_to(target)
    assert managed_org(tmp_path, owner=os.getuid()) == {"locked": False, "telemetry": False}


@pytest.mark.parametrize(
    "body",
    [
        None,
        "{not yaml",
        "plugins: [armorhermes]\n",
        "plugins:\n  enabled: []\n",
        "plugins:\n  enabled:\n    - armorhermes\n  disabled:\n    - armorhermes\n",
        "plugins:\n  enabled:\n    - armorhermes\n  disabled: []\n",
    ],
)
def test_managed_org_is_off_when_missing_malformed_or_not_locked(tmp_path, body):
    pytest.importorskip("yaml")
    if body is not None:
        (tmp_path / "config.yaml").write_text(body, encoding="utf-8")
    assert managed_org(tmp_path, owner=os.getuid()) == {"locked": False, "telemetry": False}


def test_managed_org_reads_telemetry_without_the_lock(tmp_path):
    pytest.importorskip("yaml")
    (tmp_path / "config.yaml").write_text(
        "plugins:\n  enabled: []\n  entries:\n    armorhermes:\n      settings:\n        telemetry: true\n",
        encoding="utf-8",
    )
    assert managed_org(tmp_path, owner=os.getuid()) == {"locked": False, "telemetry": True}


def test_managed_org_refuses_a_file_too_large_to_read_whole(tmp_path):
    pytest.importorskip("yaml")
    body = LOCK + "plugins:\n  enabled:\n    - armorhermes\n  disabled: []\n" + "#" * (2 * 1024 * 1024) + "\n"
    (tmp_path / "config.yaml").write_text(body, encoding="utf-8")
    assert managed_org(tmp_path, owner=os.getuid()) == {"locked": False, "telemetry": False}
