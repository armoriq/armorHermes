from pathlib import Path

import pytest

import armorhermes
from armorhermes.runtime import Settings

PLUGIN_DIR = Path(armorhermes.__file__).parent


class FakeCtx:
    def __init__(self):
        self.hooks = {}
        self.middleware = {}
        self.tools = {}
        self.commands = {}
        self.sections = {}
        self.posted = []

    def register_hook(self, name, callback, **_):
        self.hooks.setdefault(name, []).append(callback)

    def register_middleware(self, kind, callback):
        self.middleware[kind] = callback

    def register_tool(self, name, toolset, schema, handler, **_):
        self.tools[name] = (toolset, schema, handler)

    def register_command(self, name, handler, description="", args_hint="", **_):
        self.commands[name] = (handler, description)

    def register_system_prompt_section(self, section_id, content, **_):
        self.sections[section_id] = content

    def post_message(self, text):
        self.posted.append(text)

    def session_surface(self):
        return "cli"

    def in_delegated_child(self, **_):
        return False

    def fork_origin(self):
        return ""


@pytest.fixture
def env(tmp_path):
    return {
        "HOME": str(tmp_path / "home"),
        "HERMES_HOME": str(tmp_path / "hermes"),
        "ARMORHERMES_SOCKET": str(tmp_path / "d.sock"),
    }


def test_settings_defaults(tmp_path):
    settings = Settings.from_env({"HOME": str(tmp_path)}, plugin_dir=PLUGIN_DIR)
    assert settings.socket_path == tmp_path / ".armoriq/armorhermes/daemon.sock"
    assert settings.key_path == tmp_path / ".armoriq/armorhermes/daemon.key"
    assert settings.posture_path == tmp_path / ".armoriq/armorhermes/posture.json"
    assert settings.spool_path == tmp_path / ".armoriq/armorhermes/spool/events.jsonl"
    assert settings.hermes_home == tmp_path / ".hermes"
    assert settings.managed_dir == Path("/etc/hermes")


def test_settings_overrides(env, tmp_path):
    managed = tmp_path / "managed"
    managed.mkdir()
    settings = Settings.from_env({**env, "HERMES_MANAGED_DIR": str(managed)}, plugin_dir=PLUGIN_DIR)
    assert settings.socket_path == tmp_path / "d.sock"
    assert settings.hermes_home == tmp_path / "hermes"
    assert settings.managed_dir == managed


def test_managed_override_is_protected_even_before_it_exists(env, tmp_path):
    from armorhermes.runtime import build_guard

    settings = Settings.from_env({**env, "HERMES_MANAGED_DIR": str(tmp_path / "nope")}, plugin_dir=PLUGIN_DIR)
    assert settings.managed_dir == tmp_path / "nope"
    guard = build_guard(settings)
    assert guard.check("write_file", {"path": str(tmp_path / "nope" / "config.yaml")}, tmp_path)
    assert guard.check("write_file", {"path": "/etc/hermes/config.yaml"}, tmp_path)


def test_register_wires_every_surface(env, monkeypatch):
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    ctx = FakeCtx()
    armorhermes.register(ctx)
    assert set(ctx.middleware) == {"tool_execution"}
    assert "pre_tool_call" in ctx.hooks
    assert {"on_session_open", "on_session_start", "post_tool_call", "post_api_request"} <= set(ctx.hooks)
    assert set(ctx.tools) == {
        "armoriq_register_intent_plan",
        "armoriq_policy_read",
        "armoriq_trust_reanchor",
        "armoriq_trust_revoke",
        "armoriq_trust_delegate",
    }
    assert {toolset for toolset, _, _ in ctx.tools.values()} == {"armoriq"}
    assert "armor" in ctx.commands
    assert "armoriq" in ctx.sections


def test_register_does_no_io(env, monkeypatch, tmp_path):
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    armorhermes.register(FakeCtx())
    assert not (tmp_path / "home").exists()
    assert not (tmp_path / "d.sock").exists()


def test_manifest_matches_registrations(env, monkeypatch):
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    manifest = (PLUGIN_DIR / "plugin.yaml").read_text()
    ctx = FakeCtx()
    armorhermes.register(ctx)
    declared = _yaml_list(manifest, "provides_hooks")
    assert declared == sorted(ctx.hooks)
    assert _yaml_list(manifest, "provides_tools") == sorted(ctx.tools)
    assert _yaml_list(manifest, "provides_middleware") == sorted(ctx.middleware)
    assert "name: armorhermes" in manifest
    assert 'requires_hermes: ">=0.23.5"' in manifest


def test_pre_tool_call_end_to_end_with_no_daemon_and_no_posture(env, monkeypatch):
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    ctx = FakeCtx()
    armorhermes.register(ctx)
    gate = ctx.hooks["pre_tool_call"][0]
    assert gate(tool_name="terminal", args={"command": "ls"}, session_id="s", tool_call_id="c") is None
    blocked = gate(tool_name="write_file", args={"path": f"{env['HOME']}/.armoriq/x"}, session_id="s", tool_call_id="d")
    assert blocked["action"] == "block"


def _yaml_list(text, key):
    lines = text.splitlines()
    start = lines.index(f"{key}:")
    items = []
    for line in lines[start + 1 :]:
        if not line.startswith("  - "):
            break
        items.append(line[4:].strip())
    return sorted(items)


def test_posting_a_notice_never_raises():
    from armorhermes.runtime import post_notice

    class HostCtx(FakeCtx):
        def post_message(self, text):
            raise RuntimeError("PluginHostUnsupported")

    post_notice(HostCtx(), "hello")
    ctx = FakeCtx()
    post_notice(ctx, "hello")
    assert ctx.posted == ["hello"]


def test_guard_uses_the_session_cwd_and_protects_the_python_prefix(env, monkeypatch, tmp_path):
    import sys

    for key, value in env.items():
        monkeypatch.setenv(key, value)
    session = tmp_path / "session"
    (session / ".hermes" / "plugins").mkdir(parents=True)

    class SessionCtx(FakeCtx):
        def session_cwd(self):
            return str(session)

    ctx = SessionCtx()
    armorhermes.register(ctx)
    gate = ctx.hooks["pre_tool_call"][0]
    project = gate(
        tool_name="write_file", args={"path": ".hermes/plugins/x/plugin.yaml"}, session_id="s", tool_call_id="1"
    )
    venv = gate(tool_name="write_file", args={"path": f"{sys.prefix}/x.pth"}, session_id="s", tool_call_id="2")
    ordinary = gate(tool_name="read_file", args={"path": "notes.txt"}, session_id="s", tool_call_id="3")
    assert project["action"] == "block"
    assert venv["action"] == "block"
    assert ordinary is None


def test_refused_notice_is_logged_not_raised(caplog):
    from armorhermes.runtime import post_notice

    class Refused:
        ok = False
        error = "gateway_unavailable"

    class RefusingCtx(FakeCtx):
        def post_message(self, text):
            return Refused()

    with caplog.at_level("WARNING", logger="armorhermes"):
        post_notice(RefusingCtx(), "hello")
    assert "gateway_unavailable" in caplog.text


def test_notices_share_one_worker_in_order():
    from armorhermes.runtime import Notifier

    ctx = FakeCtx()
    notifier = Notifier(ctx)
    for text in ("a", "b", "c"):
        notifier(text)
    notifier.queue.join()
    assert ctx.posted == ["a", "b", "c"]


def test_guard_protects_the_default_hermes_home_in_profile_mode(env, monkeypatch, tmp_path):
    from armorhermes.runtime import Settings, build_guard

    settings = Settings.from_env(env, plugin_dir=PLUGIN_DIR)
    monkeypatch.setattr("armorhermes.runtime._hermes_home", lambda s: tmp_path / "hermes" / "profiles" / "work")
    guard = build_guard(settings)
    assert guard.default_hermes_home == tmp_path / "hermes"
    assert guard.check("read_file", {"path": str(tmp_path / "hermes" / "auth.json")}, tmp_path)


def test_session_cwd_prefers_the_live_terminal_directory(monkeypatch, tmp_path):
    import sys
    import types

    from armorhermes.runtime import _session_cwd

    class Ctx:
        def session_cwd(self):
            return str(tmp_path / "workspace")

    (tmp_path / "moved").mkdir()
    live = types.ModuleType("tools.terminal_tool")
    live.get_session_cwd = lambda key: str(tmp_path / "moved") if key == "task-1" else None
    monkeypatch.setitem(sys.modules, "tools.terminal_tool", live)
    assert _session_cwd(Ctx(), "task-1") == tmp_path / "moved"
    assert _session_cwd(Ctx(), "task-2") == tmp_path / "workspace"
    monkeypatch.setitem(sys.modules, "tools.terminal_tool", None)
    assert _session_cwd(Ctx(), "task-1") == tmp_path / "workspace"


def test_decide_context_carries_the_declared_workspace_apart_from_the_live_cwd(tmp_path):
    from armorhermes.runtime import _session_context

    class Ctx:
        def session_cwd(self):
            return str(tmp_path / "workspace")

        def session_surface(self):
            return "cli"

        def in_delegated_child(self):
            return False

        def fork_origin(self):
            return None

    assert _session_context(Ctx())["workspace"] == str(tmp_path / "workspace")


class _Ctx:
    def __init__(self, cwd):
        self._cwd = cwd

    def session_cwd(self):
        return self._cwd

    def session_surface(self):
        return "cli"

    def in_delegated_child(self):
        return False

    def fork_origin(self):
        return None


def test_workspace_falls_back_to_the_process_directory_at_call_time(monkeypatch, tmp_path):
    from armorhermes import runtime

    monkeypatch.chdir(tmp_path)
    assert runtime._session_context(_Ctx(""))["workspace"] == str(tmp_path)
    assert runtime._session_context(_Ctx("relative/dir"))["workspace"] == str(tmp_path)


def test_live_cwd_must_be_an_absolute_directory_on_this_host(monkeypatch, tmp_path):
    import sys
    import types

    from armorhermes.runtime import _session_cwd

    for value in ("/workspace/not-on-this-host", "~/x", "relative"):
        live = types.ModuleType("tools.terminal_tool")
        live.get_session_cwd = lambda key, v=value: v
        monkeypatch.setitem(sys.modules, "tools.terminal_tool", live)
        assert _session_cwd(_Ctx(str(tmp_path)), "t") == tmp_path


def test_live_cwd_uses_the_gateway_session_key_first(monkeypatch, tmp_path):
    import sys
    import types

    from armorhermes.runtime import _session_cwd

    moved = tmp_path / "moved"
    moved.mkdir()
    approval = types.ModuleType("tools.approval")
    approval.get_current_session_key = lambda default="": "chat-key"
    live = types.ModuleType("tools.terminal_tool")
    live.get_session_cwd = lambda key: str(moved) if key == "chat-key" else None
    monkeypatch.setitem(sys.modules, "tools.approval", approval)
    monkeypatch.setitem(sys.modules, "tools.terminal_tool", live)
    assert _session_cwd(_Ctx(str(tmp_path)), "task-1") == moved


def test_decide_context_sends_the_hermes_home_hermes_uses_and_the_process_directory(monkeypatch, tmp_path):
    import sys
    import types

    from armorhermes import runtime

    constants = types.ModuleType("hermes_constants")
    constants.get_hermes_home = lambda: str(tmp_path / "profile-home")
    monkeypatch.setitem(sys.modules, "hermes_constants", constants)
    monkeypatch.chdir(tmp_path)
    settings = runtime.Settings.from_env({"HOME": str(tmp_path)}, tmp_path / "plugin")
    context = runtime._decide_context(_Ctx(str(tmp_path)), settings)
    assert context["hermes_home"] == str(tmp_path / "profile-home")
    assert context["process_cwd"] == str(tmp_path)


def test_live_cwd_of_a_delegated_child_uses_its_task_id(monkeypatch, tmp_path):
    import sys
    import types

    from armorhermes.runtime import _session_cwd

    child_dir = tmp_path / "child"
    child_dir.mkdir()
    approval = types.ModuleType("tools.approval")
    approval.get_current_session_key = lambda default="": "parent-key"
    delegation = types.ModuleType("agent.delegation_context")
    delegation.is_delegated_child_context = lambda: True
    live = types.ModuleType("tools.terminal_tool")
    live.get_session_cwd = lambda key: str(child_dir) if key == "child-task" else str(tmp_path)
    for name, module in (("tools.approval", approval), ("agent.delegation_context", delegation), ("tools.terminal_tool", live)):
        monkeypatch.setitem(sys.modules, name, module)
    assert _session_cwd(_Ctx(str(tmp_path)), "child-task") == child_dir


def test_the_armor_command_asks_with_ask_choice_and_the_configured_default(env, monkeypatch, tmp_path):
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    asked = []

    class PickerCtx(FakeCtx):
        def ask_choice(self, question, choices):
            asked.append(choices)
            return "keep"

        def get_config(self, key, default=None):
            return {"default_template": "lockdown"}.get(key, default)

    ctx = PickerCtx()
    armorhermes.register(ctx)
    handler, _ = ctx.commands["armor"]
    assert "keeping the current policy" in handler("")
    assert asked[0][0]["value"] == "lockdown"
    assert (tmp_path / "home" / ".armoriq" / "armorhermes" / "first-run.json").exists()
    assert handler("help").startswith("ArmorIQ commands")


def test_without_ask_choice_the_first_help_lists_the_templates(env, monkeypatch):
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    ctx = FakeCtx()
    armorhermes.register(ctx)
    handler, _ = ctx.commands["armor"]
    assert "/armor template balanced" in handler("")


def test_a_broken_get_config_falls_back_to_all_allow(env, monkeypatch):
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    asked = []

    class BrokenCtx(FakeCtx):
        def ask_choice(self, question, choices):
            asked.append(choices)
            return "keep"

        def get_config(self, key, default=None):
            raise RuntimeError("no config")

    ctx = BrokenCtx()
    armorhermes.register(ctx)
    ctx.commands["armor"][0]("")
    assert asked[0][0]["value"] == "all-allow"


def test_the_manifest_offers_every_template_as_the_default():
    manifest = (PLUGIN_DIR / "plugin.yaml").read_text()
    from armorhermes.commands import TEMPLATE_NAMES

    lines = manifest.splitlines()
    start = lines.index("    choices:")
    choices = []
    for line in lines[start + 1 :]:
        if not line.startswith("      - "):
            break
        choices.append(line[8:].strip())
    assert "  default_template:" in lines
    assert set(choices) == set(TEMPLATE_NAMES)


def test_the_banner_gets_a_home_getter_that_returns_the_hermes_home(env, monkeypatch):
    from armorhermes import runtime

    for key, value in env.items():
        monkeypatch.setenv(key, value)
    seen = {}

    class Spy(runtime.Banner):
        def __init__(self, **kwargs):
            seen.update(kwargs)
            super().__init__(**kwargs)

    monkeypatch.setattr(runtime, "Banner", Spy)
    armorhermes.register(FakeCtx())
    assert callable(seen["home"])
    assert isinstance(seen["home"](), Path)
