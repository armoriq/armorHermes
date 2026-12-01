import pytest

from armorhermes.guard import Guard


@pytest.fixture
def home(tmp_path):
    return tmp_path / "home"


@pytest.fixture
def guard(home, tmp_path):
    return Guard(
        home=home,
        hermes_home=home / ".hermes",
        plugin_dir=home / ".hermes" / "plugins" / "armorhermes",
        managed_dir=tmp_path / "etc" / "hermes",
    )


@pytest.fixture
def full_guard(home, tmp_path):
    return Guard(
        home=home,
        hermes_home=home / ".hermes",
        plugin_dir=home / ".hermes" / "plugins" / "armorhermes",
        managed_dir=tmp_path / "etc" / "hermes",
        extra_write_roots=(tmp_path / "hermes-agent", tmp_path / "venv"),
    )


@pytest.fixture
def cwd(home):
    work = home / "work"
    work.mkdir(parents=True)
    return work
