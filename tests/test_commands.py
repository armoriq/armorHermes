from armorhermes.client import DaemonUnavailable
from armorhermes.commands import Commands


class FakeClient:
    def __init__(self, reply=None, error=None):
        self.reply = reply
        self.error = error
        self.calls = []

    def request(self, kind, body):
        self.calls.append((kind, body))
        if self.error:
            raise self.error
        return self.reply


def make(client, posture="enforce"):
    return Commands(client=client, posture=lambda: posture, version="0.1.0", socket_path="/tmp/d.sock")


def test_help_lists_the_policy_commands_without_the_daemon():
    client = FakeClient(error=DaemonUnavailable("down"))
    text = make(client).handle("help")
    for word in ("status", "template", "mcp", "profile", "yes", "no"):
        assert word in text
    assert client.calls == []
    assert make(client).handle("") == text


def test_status_with_daemon_includes_its_report():
    client = FakeClient({"text": "Mode: Block\nPlan: none"})
    text = make(client).handle("status", session_id="s1")
    assert "ArmorHermes 0.1.0" in text
    assert "Mode: Block" in text
    assert client.calls[0] == ("command", {"text": "status", "ids": {"session_id": "s1"}})


def test_status_without_daemon_reports_the_fallback():
    text = make(FakeClient(error=DaemonUnavailable("down")), posture="enforce").handle("status")
    assert "not running" in text
    assert "blocked" in text


def test_status_lists_the_known_limits():
    text = make(FakeClient({"text": ""})).handle("status")
    assert "ctx.dispatch_tool" in text


def test_other_commands_are_forwarded():
    client = FakeClient({"text": "Template lockdown staged. Reply /armor yes to apply."})
    text = make(client).handle("  template lockdown ", session_id="s1")
    assert text.startswith("Template lockdown staged")
    assert client.calls[0] == ("command", {"text": "template lockdown", "ids": {"session_id": "s1"}})


def test_forwarded_command_without_daemon_explains():
    text = make(FakeClient(error=RuntimeError("x"))).handle("list")
    assert "ArmorIQ" in text and "not running" in text


def test_reply_without_text_is_handled():
    assert "ArmorIQ" in make(FakeClient({})).handle("list")


def test_empty_reply_is_not_reported_as_a_dead_service():
    text = make(FakeClient({"text": ""})).handle("sync")
    assert "not running" not in text


def test_limits_mention_other_plugins_rewriting_args():
    assert "modify" in make(FakeClient({"text": "ok"})).handle("status")
