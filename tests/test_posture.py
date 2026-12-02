import json

import pytest

from armorhermes.posture import load_posture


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
