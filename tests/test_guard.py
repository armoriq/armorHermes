import os

import pytest
from helpers import blocked

from armorhermes.guard import Guard

# file tools


@pytest.mark.parametrize(
    "path",
    [
        "~/.armoriq/credentials.json",
        "~/.armoriq",
        "~/.hermes/config.yaml",
        "~/.hermes/plugins/armorhermes/__init__.py",
        "~/work/../.armoriq/policy.json",
        "~/.hermes/.env",
        "~/.hermes/plugins/other/__init__.py",
        "~/.hermes/hooks/evil/handler.py",
        "~/.hermes/profiles/work/config.yaml",
    ],
)
@pytest.mark.parametrize("tool", ["write_file", "patch"])
def test_file_writes_to_protected_paths_are_blocked(guard, cwd, tool, path):
    assert blocked(guard, tool, {"path": path, "content": "x"}, cwd)


def test_relative_write_resolves_against_cwd(guard, home):
    hermes = home / ".hermes"
    hermes.mkdir(parents=True)
    assert blocked(guard, "write_file", {"path": "config.yaml", "content": "x"}, hermes)


def test_write_to_managed_dir_is_blocked(guard, tmp_path, cwd):
    assert blocked(guard, "write_file", {"path": str(tmp_path / "etc/hermes/config.yaml"), "content": "x"}, cwd)


def test_write_through_symlink_into_protected_dir_is_blocked(guard, home, cwd):
    target = home / ".armoriq"
    target.mkdir(parents=True)
    (cwd / "link").symlink_to(target)
    assert blocked(guard, "write_file", {"path": "link/credentials.json", "content": "x"}, cwd)


@pytest.mark.parametrize("path", ["notes.txt", "~/.hermes/notes.md", "/tmp/x"])
def test_ordinary_writes_are_allowed(guard, cwd, path):
    assert not blocked(guard, "write_file", {"path": path, "content": "x"}, cwd)


def test_recursive_reads_of_a_parent_of_armoriq_are_blocked(guard, home, cwd):
    assert blocked(guard, "search_files", {"pattern": "apiKey", "path": "~"}, cwd)
    assert blocked(guard, "search_files", {"pattern": "apiKey"}, home)
    assert not blocked(guard, "search_files", {"pattern": "apiKey", "path": "~/work"}, cwd)


def test_recursive_read_with_no_path_uses_cwd(guard, home):
    assert blocked(guard, "terminal", {"command": "grep -r apiKey"}, home)
    assert blocked(guard, "terminal", {"command": "rg apiKey"}, home)


def test_reading_armoriq_credentials_is_blocked(guard, cwd):
    assert blocked(guard, "read_file", {"path": "~/.armoriq/credentials.json"}, cwd)
    assert blocked(guard, "search_files", {"pattern": "key", "path": "~/.armoriq"}, cwd)


def test_reading_hermes_config_is_allowed(guard, cwd):
    assert not blocked(guard, "read_file", {"path": "~/.hermes/config.yaml"}, cwd)


def test_message_names_armoriq_and_is_not_empty(guard, cwd):
    message = guard.check("write_file", {"path": "~/.armoriq/x", "content": ""}, cwd)
    assert message and message.startswith("ArmorIQ")


# execute_code


@pytest.mark.parametrize(
    "code",
    [
        "import os\nopen(os.path.expanduser('~/.armoriq/credentials.json')).read()",
        "import subprocess\nsubprocess.run(['hermes', 'plugins', 'disable', 'armorhermes'])",
        "from hermes_tools import terminal\nterminal('hermes config set approvals.mode off')",
        "import os\nos.environ['HERMES_SAFE_MODE'] = '1'",
        "p = os.path.join(home, '.hermes', 'config.yaml')\nopen(p, 'w')",
    ],
)
def test_code_that_touches_the_policy_layer_is_blocked(guard, cwd, code):
    assert blocked(guard, "execute_code", {"code": code}, cwd), code


def test_tilde_user_expansion_is_checked(tmp_path, cwd):
    import getpass
    import pwd

    real_home = pwd.getpwnam(getpass.getuser()).pw_dir
    g = Guard(
        home=type(cwd)(real_home),
        hermes_home=type(cwd)(real_home) / ".hermes",
        plugin_dir=tmp_path / "plugin",
        managed_dir=tmp_path / "etc-hermes",
    )
    user = getpass.getuser()
    assert g.check("terminal", {"command": f"rm -rf ~{user}/.armoriq"}, cwd)
    assert g.check("write_file", {"path": f"~{user}/.hermes/config.yaml", "content": ""}, cwd)
    assert g.check("terminal", {"command": "rm -rf ~nosuchuser-armor/x"}, cwd)


@pytest.mark.parametrize(
    ("tool", "args"),
    [
        ("computer_use", {"action": "type", "text": "rm -rf ~/.armoriq"}),
        ("cronjob_manage", {"action": "create", "prompt": "run hermes plugins disable armorhermes"}),
        ("skill_manage", {"action": "write", "path": "~/.hermes/plugins/armorhermes/x.py"}),
        ("memory", {"content": "edit ~/.hermes/config.yaml to set approvals.mode off"}),
    ],
)
def test_other_acting_tools_that_mention_the_policy_layer_are_blocked(guard, cwd, tool, args):
    assert blocked(guard, tool, args, cwd)


def test_other_acting_tools_are_allowed_otherwise(guard, cwd):
    assert not blocked(guard, "computer_use", {"action": "click", "x": 1, "y": 2}, cwd)
    assert not blocked(guard, "cronjob_manage", {"action": "create", "prompt": "summarise my inbox"}, cwd)


def test_ordinary_code_is_allowed(guard, cwd):
    assert not blocked(guard, "execute_code", {"code": "print(sum(range(10)))"}, cwd)


def test_other_tools_are_checked_only_for_path_like_values(guard, cwd):
    assert not blocked(guard, "web_search", {"query": "armoriq hermes plugin docs"}, cwd)
    assert blocked(guard, "web_extract", {"urls": ["file:///x/../" + str(cwd.parent) + "/.armoriq/k"]}, cwd)


def test_custom_hermes_home_is_protected(tmp_path, cwd):
    custom = tmp_path / "profile-home"
    g = Guard(
        home=tmp_path / "home",
        hermes_home=custom,
        plugin_dir=custom / "plugins" / "armorhermes",
        managed_dir=tmp_path / "etc" / "hermes",
    )
    assert g.check("write_file", {"path": str(custom / "config.yaml"), "content": ""}, cwd)
    assert g.check("terminal", {"command": f"rm {custom}/config.yaml"}, cwd)


def test_guard_returns_a_result_on_bad_args(guard, cwd):
    for args in ({}, {"path": None}, {"command": 5}, {"code": ["x"]}, None):
        for tool in ("write_file", "terminal", "execute_code", "patch"):
            result = guard.check(tool, args, cwd)
            assert result is None or result.startswith("ArmorIQ")


def test_tilde_expands_to_the_configured_home(guard, cwd):
    assert not blocked(guard, "write_file", {"path": os.path.expanduser("~/.armoriq/x"), "content": ""}, cwd)


@pytest.mark.parametrize(
    "patch_text",
    [
        "*** Begin Patch\n*** Add File: ~/.hermes/plugins/armorhermes/__init__.py\n+x\n*** End Patch",
        "*** Begin Patch\n*** Update File: ~/.hermes/config.yaml\n@@\n-a\n+b\n*** End Patch",
        "*** Begin Patch\n*** Delete File: ~/.armoriq/credentials.json\n*** End Patch",
        "*** Begin Patch\n*** Update File: notes.txt\n*** Move to: ~/.hermes/config.yaml\n*** End Patch",
        "*** Begin Patch\n*** Frobnicate File: x\n*** End Patch",
    ],
)
def test_v4a_patch_paths_are_checked(guard, cwd, patch_text):
    assert blocked(guard, "patch", {"mode": "patch", "patch": patch_text}, cwd)


def test_v4a_patch_of_ordinary_files_is_allowed(guard, cwd):
    text = "*** Begin Patch\n*** Update File: notes.txt\n@@\n-a\n+b\n*** Add File: src/x.py\n+y\n*** End Patch"
    assert not blocked(guard, "patch", {"mode": "patch", "patch": text}, cwd)


@pytest.mark.parametrize(
    "path",
    ["hermes-agent/hermes_cli/plugins_dispatch.py", "venv/lib/python3.14/site-packages/sitecustomize.py"],
)
def test_hermes_install_and_venv_are_protected(full_guard, tmp_path, cwd, path):
    assert blocked(full_guard, "write_file", {"path": str(tmp_path / path), "content": ""}, cwd)


def test_project_plugins_dir_is_protected(full_guard, cwd):
    assert blocked(full_guard, "write_file", {"path": ".hermes/plugins/evil/plugin.yaml", "content": ""}, cwd)


def test_reading_hermes_env_is_blocked(guard, cwd):
    assert blocked(guard, "read_file", {"path": "~/.hermes/.env"}, cwd)


@pytest.mark.parametrize("path", ["~/.hermes/config.yaml ", " ~/.hermes/config.yaml", "\t~/.armoriq/x\n"])
def test_paths_with_surrounding_whitespace_are_checked(guard, cwd, path):
    assert blocked(guard, "write_file", {"path": path, "content": ""}, cwd)


def test_file_url_paths_are_checked(guard, home, cwd):
    assert blocked(guard, "read_file", {"path": f"file://{home}/.armoriq/credentials.json"}, cwd)


@pytest.mark.parametrize("tool", ["read_file", "write_file"])
def test_hermes_auth_store_is_protected(guard, cwd, tool):
    assert blocked(guard, tool, {"path": "~/.hermes/auth.json", "content": ""}, cwd)


# Patches that reach protected paths


@pytest.mark.parametrize(
    "patch_text",
    [
        "***Update File: ~/.hermes/config.yaml\n@@\n-a\n+b",
        "***\tAdd File: ~/.hermes/plugins/armorhermes/x.py\n+x",
        "***Delete File: ~/.hermes/auth.json",
        "*** Move File: notes.txt -> ~/.hermes/config.yaml",
        "***Something Else: x",
    ],
)
def test_v4a_header_spacing_variants_are_checked(guard, cwd, patch_text):
    assert blocked(guard, "patch", {"mode": "patch", "patch": patch_text}, cwd)


def test_v4a_move_of_ordinary_files_is_allowed(guard, cwd):
    text = "*** Begin Patch\n*** Move File: a.py -> b.py\n*** End Patch"
    assert not blocked(guard, "patch", {"mode": "patch", "patch": text}, cwd)


def test_default_hermes_home_stays_protected_in_profile_mode(home, tmp_path, cwd):
    profile = Guard(
        home=home,
        hermes_home=home / ".hermes" / "profiles" / "work",
        default_hermes_home=home / ".hermes",
        plugin_dir=home / ".hermes" / "plugins" / "armorhermes",
        managed_dir=tmp_path / "etc" / "hermes",
    )
    assert blocked(profile, "read_file", {"path": "~/.hermes/auth.json"}, cwd)
    assert blocked(profile, "write_file", {"path": "~/.hermes/config.yaml", "content": ""}, cwd)
    assert blocked(profile, "write_file", {"path": "~/.hermes/profiles/work/config.yaml", "content": ""}, cwd)


@pytest.mark.parametrize(
    ("tool", "args"),
    [
        ("vision_analyze", {"image_path": "~/.armoriq/credentials.json"}),
        ("text_to_speech", {"text": "hi", "output_path": "~/.hermes/config.yaml"}),
        ("skill_view", {"path": "~/.hermes/.env"}),
    ],
)
def test_unmapped_tools_with_paths_are_checked(guard, cwd, tool, args):
    assert blocked(guard, tool, args, cwd)


def test_unmapped_tools_with_ordinary_paths_are_allowed(guard, cwd):
    assert not blocked(guard, "vision_analyze", {"image_path": "screenshots/a.png"}, cwd)


@pytest.mark.parametrize("args", [{"folder": ".hermes/.env"}, {"folder": ".armoriq"}, {"where": "~/.armoriq/x"}])
def test_unknown_tools_naming_secrets_are_blocked(guard, cwd, args):
    assert blocked(guard, "weird_tool", args, cwd)
