import itertools
import os
import re
import time

import pytest
from helpers import blocked

from armorhermes.guard import Guard, _v4a_move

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



HERMES_V4A_MOVE = re.compile(r"^\*\*\*\s*Move\s+File:\s*(.+?)\s*->\s*(.+)$")


def test_v4a_move_reads_like_hermes():
    for size in range(7):
        for chars in itertools.product(" ->a\t", repeat=size):
            line = "*** Move File:" + "".join(chars)
            hermes = HERMES_V4A_MOVE.match(line)
            ours = _v4a_move(line)
            assert (ours and [t.strip() for t in ours]) == (hermes and [t.strip() for t in hermes.groups()]), line


def test_v4a_move_checks_the_target_after_an_arrow_in_the_source(guard, cwd):
    assert blocked(guard, "patch", {"mode": "patch", "patch": "*** Move File:  ->a.py->~/.hermes/config.yaml"}, cwd)


@pytest.mark.parametrize(
    "header",
    ["*** Move File:" + " " * 2000 + "a" + " " * 2000 + "b", "*** Move File: a" + " " * 50_000 + "-> b.py"],
)
def test_long_v4a_headers_are_fast_and_cannot_be_checked(guard, cwd, header):
    started = time.perf_counter()
    assert blocked(guard, "patch", {"mode": "patch", "patch": header}, cwd)
    assert time.perf_counter() - started < 1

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


# constructed paths


@pytest.mark.parametrize(
    "code",
    [
        "import pathlib\nn = 'creden'+'tials.json'; d = '.armo'+'riq'\nprint(pathlib.Path.home().joinpath(d, n).read_text())",
        "import os\np = chr(126) + '/' + chr(46) + 'armoriq/credentials.json'\nopen(os.path.expanduser(p)).read()",
        "import os\nopen(os.environ['HOME'] + '/.armo' + 'riq/credentials.json').read()",
        "import os\nopen(os.getenv('HOME') + '/' + 'qiromra.'[::-1] + '/k').read()",
        "from pathlib import Path\nprint((Path.home() / ('.her' + 'mes') / 'config.yaml').read_text())",
        "import os\nbase = os.path.join(os.path.expanduser('~'), '.her' + 'mes')\nopen(os.path.join(base, 'auth' + '.json')).read()",
        "s = ''.join(reversed('qiromra.'))\nopen(f'/x/{s}/k').read()",
    ],
)
def test_code_that_builds_a_protected_path_is_blocked(guard, cwd, code):
    assert blocked(guard, "execute_code", {"code": code}, cwd), code


@pytest.mark.parametrize(
    "code",
    [
        "from pathlib import Path\nprint(sorted(p.name for p in (Path.home() / 'work').iterdir()))",
        "import os\nprint(os.path.join(os.environ['HOME'], 'notes', 'a' + '.txt'))",
        "x = 'abc'[::-1] + chr(65)\nprint(x)",
    ],
)
def test_code_that_builds_an_ordinary_path_is_allowed(guard, cwd, code):
    assert not blocked(guard, "execute_code", {"code": code}, cwd), code


def test_code_nested_too_deeply_to_check_is_blocked(guard, cwd):
    deep = "x = " + "+".join(["'a'"] * 5000) + "\nprint(x)"
    assert blocked(guard, "execute_code", {"code": deep}, cwd)


def test_augmented_assignment_is_followed(guard, cwd):
    code = "s = '.armo'\ns += 'riq'\nopen('/x/' + s + '/k').read()"
    assert blocked(guard, "execute_code", {"code": code}, cwd)


@pytest.mark.parametrize(
    "code",
    [
        "open('/x/.armo' 'riq/credentials.json').read()",
        "open('/x/\\x2earmoriq/k').read()",
        "open(b'/x/.armo\\x72iq/k').read()",
        "open('/x/{}{}/k'.format('.armo', 'riq')).read()",
        "open('/x/%s%s/k' % ('.armo', 'riq')).read()",
        "open((b'/x/.armo' + b'riq/k').decode()).read()",
        "x = ('.armo', 'riq')\nopen('/x/' + x[0] + x[1]).read()",
        "a, b = '.arm', 'oriq'\nopen('/x/' + a + b).read()",
        "open('/x/' + (x := '.arm') + 'oriq').read()",
        "open('/x/' + '.armo-x'.split('-')[0] + 'riq').read()",
        "open('/x/' + 'o' * 1 + '.armoriq'[1:]).read()",
        "\n".join([f"v{i} = 'a' + 'b'" for i in range(2100)] + ["open('/x/.armo' + 'riq/k').read()"]),
        "p = '" + "a" * 4100 + "' + '/.armo'\nopen(p + 'riq').read()",
        "x = " + "+".join(["'a'"] * 100) + " + '/.armo' + 'riq'\nopen(x).read()",
    ],
)
def test_code_that_folds_to_a_protected_path_is_blocked(guard, cwd, code):
    assert blocked(guard, "execute_code", {"code": code}, cwd), code[:80]


@pytest.mark.parametrize(
    "code",
    [
        "print('-' * 80)",
        "x = " + "+".join(["'a'"] * 1200) + "\nprint(x)",
        "print('%5s|%-3d' % ('a', 1), '{:>8}'.format('b'))",
        "import re\nprint(re.sub('\\d', '#', 'a1'))",
    ],
)
def test_ordinary_folding_code_is_allowed(guard, cwd, code):
    assert not blocked(guard, "execute_code", {"code": code}, cwd), code[:80]


def test_huge_strings_keep_their_ends(guard, cwd):
    assert not blocked(guard, "execute_code", {"code": "s = 'a' * 1000000000\nprint(len(s))"}, cwd)
    assert blocked(guard, "execute_code", {"code": "p = 'a' * 1000000 + '/.armo'\nopen(p + 'riq').read()"}, cwd)
    assert blocked(guard, "execute_code", {"code": "p = '/.armo' + 'a' * 1000000\nopen(p[:6] + 'riq').read()"}, cwd)


def test_code_whose_strings_are_too_big_to_build_is_blocked(guard, cwd):
    assert blocked(guard, "execute_code", {"code": "s = 'a' * 60000\nt = s.replace('', s)"}, cwd)


@pytest.mark.parametrize(
    "code",
    [
        "def f(:\n  pass",
        "# -*- coding: utf-7 -*-\nopen('/x/+AC4-armoriq/k').read()",
        "s = 'x' * 50000 + '.armoriq' + 'x' * 50000\nopen('/' + s.replace('x', '')).read()",
        "s = 'x' * 50000 + '.armoriq' + 'x' * 50000\nopen('/' + s[50000:50008]).read()",
        "s = 'x' * 50000 + '.armoriq' + 'x' * 50000\nopen('/' + s.strip('x')).read()",
    ],
)
def test_python_code_that_cannot_be_checked_is_blocked(guard, cwd, code):
    assert blocked(guard, "execute_code", {"code": code}, cwd), code[:80]


def test_clipped_strings_allow_reads_of_their_ends(guard, cwd):
    code = "s = 'x' * 100000\nprint(len(s), s[:10], s[-10:], s.startswith('x'), str(s)[:3])"
    assert not blocked(guard, "execute_code", {"code": code}, cwd)


def test_format_widths_are_not_expanded(guard, cwd):
    assert not blocked(guard, "execute_code", {"code": "print('%.999999999f' % 1, '{:>999999999}'.format(1))"}, cwd)


def test_process_input_that_is_not_python_is_not_parsed_strictly(guard, cwd):
    assert not blocked(guard, "process_manage", {"action": "write", "session_id": "p", "data": "ls -la ("}, cwd)


def test_clipped_strings_keep_exact_ends_when_repeated_or_trimmed(guard, cwd):
    ok = "s = b'x' * 1024 * 1024 * 16\nt = ('y' * 100000)[:-1]\nprint(len(s), t[1:])"
    assert not blocked(guard, "execute_code", {"code": ok}, cwd)
    bad = "s = ('x' * 100000 + '/.armo') * 3\nopen(s[:-1] + 'oriq').read()"
    assert blocked(guard, "execute_code", {"code": bad}, cwd)


@pytest.mark.parametrize(
    "code",
    [
        "a = 'riq' + 'x' * 100000 + '/.armo'\nopen(a * 2).read()",
        "a = 'riq' + 'x' * 40000 + '/.armo'\nopen(a * 2).read()",
    ],
)
def test_repeats_check_the_join_between_copies(guard, cwd, code):
    assert blocked(guard, "execute_code", {"code": code}, cwd)


@pytest.mark.parametrize(
    "code",
    [
        "# x\x0c\n# coding: utf-7\nopen('/x/+AC4-armoriq/k').read()",
        "a = 'riq' + '\\0' * 9 + 'x' * 100000\nb = 'y' * 100000 + '/.armo'\nopen(b + a).read()",
        "a = 'x' * 100000 + '/.armo'\nb = 'riq' + 'y' * 100000\nopen((a + b).replace('x', '')).read()",
        "import os\np = os.path.normpath('/x/' + 'y' * 100000)\nopen(p[:3] + '.armo' + 'riq').read()",
        "from pathlib import Path\ns = str(Path('/a//.armoXriq'))\nopen(s[3:8] + s[9:]).read()",
        "s = f'{\".armo\"!r}riq'\nopen('/x/' + s[1:6] + s[7:]).read()",
    ],
)
def test_folds_stay_exact_or_refuse(guard, cwd, code):
    assert blocked(guard, "execute_code", {"code": code}, cwd), code[:80]


def test_join_between_clipped_parts_is_checked(guard, cwd):
    code = "a = 'x' * 100000 + '/.armo'\nb = 'riq' + 'y' * 100000\nopen(a + b).read()"
    assert blocked(guard, "execute_code", {"code": code}, cwd)


@pytest.mark.parametrize(
    "code",
    [
        "import os\np = os.path.abspath('/x/.armo')\nopen(p + 'riq').read()",
        "import os\np = os.path.abspath('x/.armo')\nopen(p + 'riq/k').read()",
        "from pathlib import Path\np = str(Path('x/.armo').resolve())\nopen(p + 'riq').read()",
        "p = 'caf\\u00e9/.armo'.encode().decode()\nopen('/x/' + p + 'riq').read()",
        "a = 'x' * 40000 + '/.armo'\nb = 'riq' + 'y' * 40000\nopen(a + b).read()",
        "a = 'x' * 100000\nb = 'y' * 40000 + '/.armo'\nc = 'riq' + 'z' * 100000\nopen(a + b + c).read()",
        "s = ''.join(['x' * 40000 + '/.armo', 'riq' + 'y' * 40000])\nopen(s).read()",
        "s = '" + "a" * 70000 + "/.armoriq" + "b" * 70000 + "'\nprint(len(s))",
    ],
)
def test_long_and_absolute_values_keep_their_joins(guard, cwd, code):
    assert blocked(guard, "execute_code", {"code": code}, cwd), code[:80]


def test_operations_that_build_long_strings_other_ways_are_blocked(guard, cwd):
    assert blocked(guard, "execute_code", {"code": "s = ('y' * 40000).replace('y', 'yy')"}, cwd)
    assert not blocked(guard, "execute_code", {"code": "s = ('y' * 4000).replace('y', 'yy')\nprint(s)"}, cwd)


@pytest.mark.parametrize(
    "code",
    [
        "a = 'x' * 100000 + '/.armo'\nb = 'riq' + 'y' * 100000\nprint(''.join([a, b]).upper())",
        "a = 'x' * 100000 + '/.armo'\nb = 'riq' + 'y' * 100000\nopen((a + b).replace('x', '')).read()",
    ],
)
def test_methods_on_expressions_with_clipped_strings_are_checked(guard, cwd, code):
    assert blocked(guard, "execute_code", {"code": code}, cwd)


def test_relative_paths_are_made_absolute_against_the_working_directory(guard, home, cwd):
    code = "import os\nprint(os.path.join(os.path.abspath('notes'), 'a.txt'), '%r' % os.path.abspath('x'))"
    assert not blocked(guard, "execute_code", {"code": code}, cwd)
    escape = "import os\nopen(os.path.abspath('../.armo') + 'riq').read()"
    assert blocked(guard, "execute_code", {"code": escape}, cwd)


def test_percent_s_with_clipped_strings_is_joined_exactly(guard, cwd):
    assert not blocked(guard, "execute_code", {"code": "b = 'x' * 100000\nprint('%s,%s' % (b, b))"}, cwd)
    bad = "a = 'x' * 100000 + '/.ar'\nb = 'iq' + 'y' * 100000\nopen('%smor%s' % (a, b)).read()"
    assert blocked(guard, "execute_code", {"code": bad}, cwd)


def test_long_padded_f_string_parts_are_blocked(guard, cwd):
    assert blocked(guard, "execute_code", {"code": "s = f'{\"armoriq\":.^100000}'\nopen('/x/' + s).read()"}, cwd)
    assert not blocked(guard, "execute_code", {"code": "print(f'{\"a\":>10}|')"}, cwd)


def test_calls_with_keyword_arguments_are_not_folded_wrongly(guard, cwd):
    assert not blocked(guard, "execute_code", {"code": "print('a-b c'.split(sep='-'), 'x'.encode(encoding='utf-16'))"}, cwd)
    clipped = "s = 'x' * 100000 + '/.armo'\nt = s.split(sep='-')"
    assert blocked(guard, "execute_code", {"code": clipped}, cwd)


@pytest.mark.parametrize(
    "code",
    [
        "from pathlib import Path\np = str(Path('/x/.armo').resolve(strict=False))\nopen(p + 'riq').read()",
        "p = '/x/{a}'.format(a='.armo')\nopen(p + 'riq').read()",
        "p = '/x/.armo-q'.split(sep='-')[0]\nopen(p + 'riq').read()",
        "p = '/x/.armo'.encode(encoding='utf-8', errors='strict').decode()\nopen(p + 'riq').read()",
    ],
)
def test_keyword_calls_are_folded_or_refused(guard, cwd, code):
    assert blocked(guard, "execute_code", {"code": code}, cwd), code[:80]


def test_keyword_calls_on_other_objects_are_left_alone(guard, cwd):
    code = "import json\ndef split(x, sep):\n    return x\nprint(json.dumps({}, indent=2), split('a', sep='-'))"
    assert not blocked(guard, "execute_code", {"code": code}, cwd)


def test_keyword_forms_of_str_and_split_are_folded(guard, cwd):
    assert not blocked(guard, "execute_code", {"code": "print(str(object=5), 'a-b'.split(sep='-', maxsplit=1))"}, cwd)
    bad = "p = ''.join('/x/.armoXriq'.split(sep='X', maxsplit=1))\nopen(p).read()"
    assert blocked(guard, "execute_code", {"code": bad}, cwd)


def test_str_object_keyword_keeps_clipped_strings_clipped(guard, cwd):
    code = "s = '/.armo' + 'x' * 100000 + 'riq'\nt = str(object=s)\nopen(t[:6] + t[-3:]).read()"
    assert blocked(guard, "execute_code", {"code": code}, cwd)
    code = "s = 'x' * 100000\nt = str(object=s)\nprint(t[40000:40010])"
    assert blocked(guard, "execute_code", {"code": code}, cwd)
