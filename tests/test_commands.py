from armorhermes.client import DaemonUnavailable
from armorhermes.commands import TELEMETRY_QUESTION, Commands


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
    assert len(asked) == 2
    assert commands.handle("help").startswith("ArmorIQ commands")
    assert len(asked) == 2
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


def test_an_unanswered_picker_asks_again_in_the_next_process(tmp_path):
    first_run(FakeClient({"text": "ok"}), tmp_path, picked(None)).handle("")
    assert not (tmp_path / "state" / "first-run.json").exists()
    ask, asked = answers("keep", "no")
    first_run(FakeClient({"text": "ok"}), tmp_path, ask).handle("")
    assert len(asked) == 2
    assert (tmp_path / "state" / "first-run.json").exists()


def test_an_unanswered_picker_does_not_ask_twice_in_one_process(tmp_path):
    asked = []
    commands = first_run(FakeClient({"text": "ok"}), tmp_path, picked(None, asked))
    commands.handle("")
    assert commands.handle("help").startswith("ArmorIQ commands")
    assert len(asked) == 1


def test_a_pick_the_service_missed_is_offered_again(tmp_path):
    first_run(FakeClient(error=DaemonUnavailable("down")), tmp_path, picked("balanced")).handle("")
    assert not (tmp_path / "state" / "first-run.json").exists()


def test_an_unwritable_state_dir_still_answers(tmp_path):
    (tmp_path / "state").write_text("a file, not a directory")
    text = first_run(FakeClient({"text": "Proposed"}), tmp_path, picked("balanced")).handle("")
    assert "Proposed" in text


def test_pasted_json_keeps_its_spacing():
    client = FakeClient({"text": "ok"})
    make(client).handle('  draft validate {"metadata": {"name": "a  b"}}  ')
    assert client.calls[0][1]["text"] == 'draft validate {"metadata": {"name": "a  b"}}'


def test_help_in_capitals_is_still_help():
    assert make(FakeClient()).handle("HELP").startswith("ArmorIQ commands")


def test_a_service_error_is_shown_not_reported_as_done():
    text = make(FakeClient({"error": "the command request is not signed by the plugin"})).handle("yes")
    assert text == "ArmorIQ: the command request is not signed by the plugin"


def test_a_service_error_after_a_pick_does_not_use_up_the_first_run(tmp_path):
    text = first_run(FakeClient({"error": "the command request is not signed by the plugin"}), tmp_path, picked("balanced")).handle("")
    assert text == "ArmorIQ: the command request is not signed by the plugin"
    assert not (tmp_path / "state" / "first-run.json").exists()


def answers(*values):
    seen = []

    def pick(question, choices):
        seen.append((question, choices))
        value = values[len(seen) - 1] if len(seen) <= len(values) else None
        if isinstance(value, Exception):
            raise value
        return value

    return pick, seen


def test_first_run_yes_turns_telemetry_on(tmp_path):
    pick, seen = answers("balanced", "yes")
    client = FakeClient({"text": "Proposed"})
    first_run(client, tmp_path, pick).handle("")
    assert [call[1]["text"] for call in client.calls] == ["template balanced", "settings telemetry on"]
    assert [q for q, _ in seen] == ["Choose a starting ArmorIQ policy", TELEMETRY_QUESTION]
    assert [c["value"] for c in seen[1][1]] == ["yes", "no"]


def test_first_run_no_or_none_sends_nothing(tmp_path):
    for answer in ("no", None, RuntimeError("no person")):
        directory = tmp_path / type(answer).__name__
        pick, seen = answers("keep", answer)
        client = FakeClient({"text": "ok"})
        first_run(client, directory, pick).handle("")
        assert len(seen) == 2
        assert client.calls == []


def test_the_telemetry_question_is_asked_once(tmp_path):
    pick, seen = answers("keep", "yes")
    commands = first_run(FakeClient({"text": "ok"}), tmp_path, pick)
    commands.handle("")
    commands.handle("help")
    assert len(seen) == 2
    assert (tmp_path / "state" / "first-run.json").exists()


def test_a_marked_install_never_asks_again(tmp_path):
    first_run(FakeClient({"text": "ok"}), tmp_path, *answers("keep", "no")[:1]).handle("")
    pick, seen = answers("keep", "yes")
    first_run(FakeClient({"text": "ok"}), tmp_path, pick).handle("help")
    assert seen == []


def test_an_invalid_template_does_not_ask_about_telemetry(tmp_path):
    pick, seen = answers("not-a-template", "yes")
    client = FakeClient({"text": "ok"})
    first_run(client, tmp_path, pick).handle("")
    assert len(seen) == 1
    assert client.calls == []


def test_a_refused_telemetry_answer_is_shown_and_not_hidden(tmp_path):
    pick, _seen = answers("keep", "yes")
    client = FakeClient({"text": "Sign in first to share telemetry."})
    text = first_run(client, tmp_path, pick).handle("")
    assert "Sign in first to share telemetry." in text
    assert "Run /armor settings telemetry on after you sign in." in text
    assert (tmp_path / "state" / "first-run.json").exists()


def test_a_missed_telemetry_request_says_how_to_retry(tmp_path):
    pick, _seen = answers("keep", "yes")
    client = FakeClient(error=DaemonUnavailable("down"))
    text = first_run(client, tmp_path, pick).handle("")
    assert "telemetry was not changed" in text
    assert "/armor settings telemetry on" in text


def test_a_successful_telemetry_answer_is_not_repeated(tmp_path):
    pick, _seen = answers("keep", "yes")
    client = FakeClient({"text": "Telemetry is on: traces and usage are shared with your ArmorIQ workspace."})
    text = first_run(client, tmp_path, pick).handle("")
    assert "Telemetry is on" not in text
