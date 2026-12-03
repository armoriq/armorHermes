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


def picked(answer, calls=None):
    def pick(question, choices):
        if calls is not None:
            calls.append((question, choices))
        if isinstance(answer, Exception):
            raise answer
        return answer

    return pick


def first_run(client, tmp_path, picker=None, default_template="all-allow"):
    return Commands(
        client=client,
        posture=lambda: "enforce",
        version="0.1.0",
        socket_path="/tmp/d.sock",
        picker=picker,
        first_run_path=str(tmp_path / "state" / "first-run.json"),
        default_template=default_template,
    )


def test_first_help_asks_for_a_template_once_and_stages_it(tmp_path):
    client = FakeClient({"text": "Proposed: apply template balanced"})
    asked = []
    commands = first_run(client, tmp_path, picked("balanced", asked))
    text = commands.handle("")
    assert "Proposed: apply template balanced" in text
    assert client.calls == [("command", {"text": "template balanced", "ids": {"session_id": ""}})]
    assert len(asked) == 1
    assert commands.handle("help").startswith("ArmorIQ commands")
    assert len(asked) == 1
    assert (tmp_path / "state" / "first-run.json").exists()


def test_the_marker_stops_a_second_process_from_asking(tmp_path):
    first_run(FakeClient({"text": "ok"}), tmp_path, picked("keep")).handle("help")
    asked = []
    assert first_run(FakeClient({"text": "ok"}), tmp_path, picked("balanced", asked)).handle("help").startswith("ArmorIQ commands")
    assert asked == []


def test_the_default_template_is_offered_first_and_keep_is_last(tmp_path):
    asked = []
    first_run(FakeClient({"text": "ok"}), tmp_path, picked("keep", asked), default_template="lockdown").handle("")
    values = [choice["value"] for choice in asked[0][1]]
    assert values[0] == "lockdown"
    assert values[-1] == "keep"
    assert len(values) == 9


def test_an_unknown_default_template_keeps_the_usual_order(tmp_path):
    asked = []
    first_run(FakeClient({"text": "ok"}), tmp_path, picked("keep", asked), default_template="nope").handle("")
    assert asked[0][1][0]["value"] == "all-allow"


def test_keep_changes_nothing(tmp_path):
    client = FakeClient({"text": "ok"})
    assert "keeping the current policy" in first_run(client, tmp_path, picked("keep")).handle("")
    assert client.calls == []


def test_no_picker_prints_the_template_list(tmp_path):
    client = FakeClient({"text": "ok"})
    text = first_run(client, tmp_path).handle("")
    assert "/armor template balanced" in text
    assert "/armor template night-owl" in text
    assert "ArmorIQ commands" in text
    assert client.calls == []


def test_an_unanswered_or_failing_picker_prints_the_template_list(tmp_path):
    for answer in (None, RuntimeError("isolated"), "not-a-template"):
        directory = tmp_path / type(answer).__name__
        client = FakeClient({"text": "ok"})
        text = first_run(client, directory, picked(answer)).handle("")
        assert "/armor template balanced" in text
        assert client.calls == []


def test_a_pick_without_the_service_says_how_to_retry(tmp_path):
    text = first_run(FakeClient(error=DaemonUnavailable("down")), tmp_path, picked("balanced")).handle("")
    assert "/armor template balanced" in text
    assert "no policy changed" in text


def test_other_commands_do_not_trigger_the_picker(tmp_path):
    asked = []
    first_run(FakeClient({"text": "ok"}), tmp_path, picked("balanced", asked)).handle("list")
    assert asked == []
    assert not (tmp_path / "state" / "first-run.json").exists()


def test_help_names_the_shipped_command_forms():
    text = make(FakeClient()).handle("help")
    for form in ("draft validate", "draft edit", "revise <draft-id>", "stage <draft-id|json>", "confirm [id]", "cancel [id]", "balanced", "night-owl"):
        assert form in text
