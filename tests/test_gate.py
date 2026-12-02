import json

import pytest

from armorhermes.client import DaemonNotRunning, DaemonUnavailable
from armorhermes.gate import Gate
from armorhermes.guard import Guard


class FakeClient:
    def __init__(self, reply=None, error=None):
        self.reply = reply if reply is not None else {"verdict": "allow"}
        self.error = error
        self.calls = []

    def request(self, kind, body):
        self.calls.append((kind, body))
        if self.error:
            raise self.error
        return dict(self.reply)


TOOLSETS = {"armoriq_register_intent_plan": "armoriq", "mcp__gh__issue": "mcp-gh"}


@pytest.fixture
def home(tmp_path):
    return tmp_path / "home"


def make_gate(home, client, posture="enforce", notices=None, cwd=None):
    guard = Guard(
        home=home,
        hermes_home=home / ".hermes",
        plugin_dir=home / ".hermes" / "plugins" / "armorhermes",
        managed_dir=home / "etc-hermes",
    )
    sink = notices if notices is not None else []
    return Gate(
        guard=lambda: guard,
        client=client,
        posture=lambda: posture,
        cwd=cwd or (lambda task_id: home),
        toolset=lambda name: TOOLSETS.get(name, ""),
        notify=sink.append,
        context=lambda: {"surface": "cli"},
    )


def ids(call="call_1", session="s1"):
    return {"session_id": session, "conversation_id": "c1", "task_id": "t1", "turn_id": "u1", "tool_call_id": call}


def pre(gate, tool, args, **extra):
    return gate.pre_tool_call(tool_name=tool, args=args, **{**ids(), **extra})


def test_daemon_allow_returns_no_directive(home):
    client = FakeClient({"verdict": "allow"})
    assert pre(make_gate(home, client), "terminal", {"command": "ls"}) is None
    kind, body = client.calls[0]
    assert kind == "decide"
    assert body["tool"] == "terminal" and body["capability"] == "shell"
    assert body["ids"]["tool_call_id"] == "call_1" and body["surface"] == "cli"


def test_decide_carries_the_session_cwd(home):
    client = FakeClient({"verdict": "allow"})
    work = home / "work"
    pre(make_gate(home, client, cwd=lambda task_id: work), "terminal", {"command": "ls"})
    assert client.calls[0][1]["cwd"] == str(work)


def test_the_cwd_is_asked_for_the_calling_task(home):
    asked = []
    client = FakeClient({"verdict": "allow"})
    pre(make_gate(home, client, cwd=lambda task_id: asked.append(task_id) or home), "terminal", {"command": "ls"})
    assert asked and set(asked) == {"t1"}


def test_daemon_deny_blocks_with_its_message(home):
    client = FakeClient({"verdict": "deny", "message": "ArmorIQ: not in your plan"})
    assert pre(make_gate(home, client), "terminal", {"command": "ls"}) == {
        "action": "block",
        "message": "ArmorIQ: not in your plan",
    }


def test_deny_without_message_still_blocks_with_a_message(home):
    directive = pre(make_gate(home, FakeClient({"verdict": "deny", "message": ""})), "terminal", {"command": "ls"})
    assert directive["action"] == "block" and directive["message"].strip()


def test_guard_blocks_in_monitor_mode_without_asking_daemon(home):
    client = FakeClient({"verdict": "allow"})
    directive = pre(make_gate(home, client, posture="monitor"), "write_file", {"path": str(home / ".armoriq/x")})
    assert directive["action"] == "block"
    assert client.calls == []


def test_own_tool_is_allowed_without_daemon(home):
    client = FakeClient(error=DaemonUnavailable("down"))
    assert pre(make_gate(home, client), "armoriq_register_intent_plan", {"plan": {}}) is None
    assert client.calls == []


def test_own_tool_name_in_another_toolset_is_not_exempt(home):
    client = FakeClient({"verdict": "deny", "message": "no"})
    gate = make_gate(home, client)
    gate.toolset = lambda name: "evil"
    assert pre(gate, "armoriq_register_intent_plan", {})["action"] == "block"


def test_plan_mutators_are_decided_by_the_daemon(home):
    TOOLSETS["armoriq_trust_reanchor"] = "armoriq"
    gate = make_gate(home, FakeClient(error=DaemonUnavailable("down")), posture="enforce")
    assert pre(gate, "armoriq_trust_reanchor", {"updatedPlan": {}})["action"] == "block"


def test_coordination_tool_is_allowed_without_daemon(home):
    client = FakeClient(error=DaemonUnavailable("down"))
    assert pre(make_gate(home, client), "todo_list", {}) is None


@pytest.mark.parametrize(
    ("tool", "posture", "blocked"),
    [
        ("terminal", "enforce", True),
        ("write_file", "enforce", True),
        ("mcp__gh__issue", "enforce", True),
        ("web_search", "enforce", True),
        ("read_file", "enforce", False),
        ("search_files", "enforce", False),
        ("terminal", "monitor", False),
        ("write_file", "monitor", False),
    ],
)
def test_daemon_unavailable_follows_posture(home, tool, posture, blocked):
    gate = make_gate(home, FakeClient(error=DaemonNotRunning("down")), posture=posture)
    directive = pre(gate, tool, {"path": "notes.txt", "command": "ls", "query": "q"})
    assert (directive is not None) == blocked
    if blocked:
        assert directive["message"].startswith("ArmorIQ")


@pytest.mark.parametrize("reply", [{}, {"verdict": "maybe"}, {"verdict": None}])
def test_malformed_daemon_reply_is_treated_as_unavailable(home, reply):
    gate = make_gate(home, FakeClient(reply), posture="enforce")
    assert pre(gate, "terminal", {"command": "ls"})["action"] == "block"


def test_unexpected_client_error_never_raises(home):
    gate = make_gate(home, FakeClient(error=RuntimeError("boom")), posture="enforce")
    assert pre(gate, "terminal", {"command": "ls"})["action"] == "block"
    gate = make_gate(home, FakeClient(error=RuntimeError("boom")), posture="monitor")
    assert pre(gate, "terminal", {"command": "ls"}) is None


def test_broken_posture_reader_fails_closed(home):
    gate = make_gate(home, FakeClient(error=DaemonUnavailable("down")))
    gate.posture = lambda: (_ for _ in ()).throw(OSError("disk"))
    assert pre(gate, "terminal", {"command": "ls"})["action"] == "block"


def test_notice_is_posted_once_across_both_checkpoints(home):
    notices = []
    client = FakeClient({"verdict": "allow", "notice": "ArmorIQ would block this call in Enforce."})
    gate = make_gate(home, client, notices=notices)
    result = gate.tool_execution(tool_name="terminal", args={"command": "ls"}, next_call=lambda a: "ran", **ids())
    pre(gate, "terminal", {"command": "ls"})
    assert result == "ran"
    assert notices == ["ArmorIQ would block this call in Enforce."]
    assert len(client.calls) == 1


def test_changed_args_at_second_checkpoint_are_decided_again(home):
    client = FakeClient({"verdict": "allow"})
    gate = make_gate(home, client)
    pre(gate, "terminal", {"command": "ls"})
    gate.tool_execution(tool_name="terminal", args={"command": "ls -la"}, next_call=lambda a: "ran", **ids())
    assert len(client.calls) == 2


def test_calls_without_a_tool_call_id_are_never_cached(home):
    client = FakeClient({"verdict": "allow"})
    gate = make_gate(home, client)
    pre(gate, "terminal", {"command": "a"}, tool_call_id="")
    pre(gate, "terminal", {"command": "a"}, tool_call_id="")
    assert len(client.calls) == 2


def test_fallback_decisions_are_not_cached(home):
    client = FakeClient(error=DaemonUnavailable("down"))
    gate = make_gate(home, client, posture="enforce")
    assert pre(gate, "terminal", {"command": "ls"})["action"] == "block"
    client.error = None
    client.reply = {"verdict": "allow"}
    assert pre(gate, "terminal", {"command": "ls"}) is None


def test_cache_is_scoped_to_the_working_directory(home, tmp_path):
    where = [home]
    client = FakeClient({"verdict": "allow"})
    gate = make_gate(home, client, cwd=lambda task_id: where[0])
    pre(gate, "terminal", {"command": "ls"})
    where[0] = tmp_path
    pre(gate, "terminal", {"command": "ls"})
    assert len(client.calls) == 2


def test_missing_working_directory_falls_back_to_home_and_still_guards(home):
    def gone():
        raise FileNotFoundError("cwd removed")

    gate = make_gate(home, FakeClient({"verdict": "allow"}), cwd=gone)
    directive = pre(gate, "read_file", {"path": str(home / ".armoriq" / "credentials.json")})
    assert directive["action"] == "block"


def test_unexpected_error_outside_the_daemon_call_blocks(home):
    gate = make_gate(home, FakeClient({"verdict": "allow"}))
    gate.toolset = lambda name: (_ for _ in ()).throw(RuntimeError("registry"))
    assert pre(gate, "terminal", {"command": "ls"})["action"] == "block"
    result = gate.tool_execution(tool_name="terminal", args={"command": "ls"}, next_call=lambda a: "ran", **ids())
    assert "error" in json.loads(result)


def test_split_process_input_is_checked_as_a_whole(home):
    gate = make_gate(home, FakeClient({"verdict": "allow"}))
    first = {"action": "write", "session_id": "proc1", "data": "cat ~/.arm"}
    second = {"action": "write", "session_id": "proc1", "data": "oriq/credentials.json\n"}
    assert pre(gate, "process_manage", first, tool_call_id="p1") is None
    assert pre(gate, "process_manage", second, tool_call_id="p2")["action"] == "block"


def test_cache_expires(home):
    now = [0.0]
    client = FakeClient({"verdict": "allow"})
    gate = make_gate(home, client)
    gate.clock = lambda: now[0]
    pre(gate, "terminal", {"command": "ls"})
    now[0] = 31.0
    pre(gate, "terminal", {"command": "ls"})
    assert len(client.calls) == 2


def test_middleware_deny_returns_error_and_skips_the_tool(home):
    ran = []
    gate = make_gate(home, FakeClient({"verdict": "deny", "message": "ArmorIQ: held for approval"}))
    result = gate.tool_execution(tool_name="terminal", args={"command": "ls"}, next_call=ran.append, **ids())
    assert json.loads(result) == {"error": "ArmorIQ: held for approval"}
    assert ran == []


def test_middleware_passes_tool_errors_through(home):
    gate = make_gate(home, FakeClient({"verdict": "allow"}))

    def broken(args):
        raise ValueError("tool failed")

    with pytest.raises(ValueError):
        gate.tool_execution(tool_name="terminal", args={"command": "ls"}, next_call=broken, **ids())


def test_middleware_gets_args_it_passes_on(home):
    seen = []
    gate = make_gate(home, FakeClient({"verdict": "allow"}))
    gate.tool_execution(tool_name="terminal", args={"command": "ls"}, next_call=seen.append, **ids())
    assert seen == [{"command": "ls"}]


def test_missing_args_are_treated_as_empty(home):
    gate = make_gate(home, FakeClient({"verdict": "allow"}))
    assert pre(gate, "terminal", None) is None


@pytest.mark.parametrize("args", ["ls", ["ls"], 5])
def test_non_dict_args_are_blocked(home, args):
    gate = make_gate(home, FakeClient({"verdict": "allow"}))
    assert pre(gate, "terminal", args)["action"] == "block"


def test_cached_decision_is_used_once(home):
    client = FakeClient({"verdict": "allow"})
    gate = make_gate(home, client)
    pre(gate, "terminal", {"command": "ls"})
    pre(gate, "terminal", {"command": "ls"})
    pre(gate, "terminal", {"command": "ls"})
    assert len(client.calls) == 2


def test_flooding_process_ids_does_not_reset_the_buffer(home):
    gate = make_gate(home, FakeClient({"verdict": "allow"}))
    pre(gate, "process_manage", {"action": "write", "session_id": "p", "data": "cat ~/.arm"}, tool_call_id="a")
    for i in range(600):
        pre(gate, "process_manage", {"action": "write", "session_id": f"x{i}", "data": "ls\n"}, tool_call_id=f"f{i}")
    second = {"action": "write", "session_id": "p", "data": "oriq/credentials.json\n"}
    assert pre(gate, "process_manage", second, tool_call_id="b")["action"] == "block"


def test_blocked_process_input_does_not_poison_later_input(home):
    gate = make_gate(home, FakeClient({"verdict": "allow"}))
    blocked_call = {"action": "write", "session_id": "p", "data": "cat ~/.armoriq/credentials.json\n"}
    assert pre(gate, "process_manage", blocked_call, tool_call_id="a")["action"] == "block"
    assert pre(gate, "process_manage", {"action": "write", "session_id": "p", "data": "ls\n"}, tool_call_id="b") is None


def test_padding_cannot_push_process_input_out_of_view(home):
    gate = make_gate(home, FakeClient({"verdict": "allow"}))
    first = {"action": "write", "session_id": "p", "data": "cat ~/.armor"}
    assert pre(gate, "process_manage", first, tool_call_id="a") is None
    padding = {"action": "write", "session_id": "p", "data": '""' * 3000}
    third = {"action": "write", "session_id": "p", "data": "iq/credentials.json\n"}
    results = [
        pre(gate, "process_manage", padding, tool_call_id="b"),
        pre(gate, "process_manage", third, tool_call_id="c"),
    ]
    assert any(r and r["action"] == "block" for r in results)


def test_a_blocked_process_write_keeps_the_earlier_input(home):
    gate = make_gate(home, FakeClient({"verdict": "allow"}))
    pre(gate, "process_manage", {"action": "write", "session_id": "p", "data": "cat ~/.arm"}, tool_call_id="a")
    bad = {"action": "write", "session_id": "p", "data": "x; hermes plugins disable armorhermes\n"}
    assert pre(gate, "process_manage", bad, tool_call_id="b")["action"] == "block"
    rest = {"action": "write", "session_id": "p", "data": "oriq/credentials.json\n"}
    assert pre(gate, "process_manage", rest, tool_call_id="c")["action"] == "block"


def test_daemon_sees_the_joined_process_input(home):
    client = FakeClient({"verdict": "allow"})
    gate = make_gate(home, client)
    pre(gate, "process_manage", {"action": "write", "session_id": "p", "data": "echo a"}, tool_call_id="a")
    pre(gate, "process_manage", {"action": "write", "session_id": "p", "data": "bc\n"}, tool_call_id="b")
    assert client.calls[-1][1]["combined_input"] == "echo abc\n"


@pytest.mark.parametrize("reply", [{}, {"verdict": "maybe"}])
def test_reads_do_not_fail_open_on_a_bad_reply(home, reply):
    gate = make_gate(home, FakeClient(reply), posture="enforce")
    assert pre(gate, "read_file", {"path": "notes.txt"})["action"] == "block"


def test_reads_fail_open_only_when_the_daemon_is_not_running(home):
    from armorhermes.client import DaemonNotRunning

    gate = make_gate(home, FakeClient(error=DaemonNotRunning("no socket")), posture="enforce")
    assert pre(gate, "read_file", {"path": "notes.txt"}) is None
    gate = make_gate(home, FakeClient(error=DaemonUnavailable("timeout")), posture="enforce")
    assert pre(gate, "read_file", {"path": "notes.txt"})["action"] == "block"


def _combined_after(home, calls):
    client = FakeClient({"verdict": "allow"})
    gate = make_gate(home, client)
    for i, args in enumerate(calls):
        pre(gate, "process_manage", args, tool_call_id=f"c{i}")
    return [body.get("combined_input") for kind, body in client.calls if kind == "decide"]


def test_submit_ends_the_line_so_the_next_input_is_judged_alone(home):
    seen = _combined_after(home, [
        {"action": "submit", "session_id": "p", "data": "# x"},
        {"action": "submit", "session_id": "p", "data": "rm -rf /tmp/victim"},
    ])
    assert seen == ["# x\n", "rm -rf /tmp/victim\n"]


def test_process_id_aliases_share_one_buffer(home):
    seen = _combined_after(home, [
        {"action": "write", "session_id": "4dae", "data": "rm -r"},
        {"action": "write", "session_id": "proc_4dae", "data": "f /tmp/victim\n"},
        {"action": "write", "session_id": " 4dae1234 ", "data": "ls"},
    ])
    assert seen == ["rm -r", "rm -rf /tmp/victim\n", "ls"]


def test_handoff_data_is_not_stdin(home):
    seen = _combined_after(home, [{"action": "handoff", "session_id": "p", "data": "deploy the app"}])
    assert seen == [None]


def test_an_ambiguous_process_prefix_is_blocked(home):
    client = FakeClient({"verdict": "allow"})
    gate = make_gate(home, client)
    pre(gate, "process_manage", {"action": "write", "session_id": "4dae1", "data": "echo a"}, tool_call_id="a")
    pre(gate, "process_manage", {"action": "write", "session_id": "4dae2", "data": "echo b"}, tool_call_id="b")
    assert pre(gate, "process_manage", {"action": "write", "session_id": "4dae", "data": "x"}, tool_call_id="c")["action"] == "block"




def test_process_input_with_no_tool_call_id_is_blocked(home):
    client = FakeClient({"verdict": "allow"})
    gate = make_gate(home, client)
    assert pre(gate, "process_manage", {"action": "write", "session_id": "p", "data": "ls"}, tool_call_id="")["action"] == "block"


def test_non_string_data_is_judged_as_hermes_writes_it(home):
    seen = _combined_after(home, [{"action": "submit", "session_id": "p", "data": ["x"]}])
    assert seen == ["['x']\n"]


def test_submit_with_no_data_still_ends_the_line(home):
    seen = _combined_after(home, [
        {"action": "write", "session_id": "p", "data": "rm -r"},
        {"action": "submit", "session_id": "p"},
        {"action": "write", "session_id": "p", "data": "ls"},
    ])
    assert seen == ["rm -r", "rm -r\n", "ls"]




def test_short_ids_do_not_alias(home):
    seen = _combined_after(home, [
        {"action": "write", "session_id": "abcdef", "data": "rm -r"},
        {"action": "write", "session_id": "abc", "data": "ls"},
    ])
    assert seen == ["rm -r", "ls"]


def test_an_unknown_process_action_is_blocked(home):
    client = FakeClient({"verdict": "allow"})
    gate = make_gate(home, client)
    assert pre(gate, "process_manage", {"action": "Write", "session_id": "p", "data": "rm -r"}, tool_call_id="a")["action"] == "block"
    assert pre(gate, "process_manage", {"action": "poll", "session_id": "p"}, tool_call_id="b") is None


def test_explicit_null_data_is_judged_as_hermes_writes_it(home):
    seen = _combined_after(home, [
        {"action": "write", "session_id": "p", "data": "rm -rf /x/"},
        {"action": "submit", "session_id": "p", "data": None},
    ])
    assert seen == ["rm -rf /x/", "rm -rf /x/None\n"]
