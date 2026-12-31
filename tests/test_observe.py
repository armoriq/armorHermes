import hashlib
import json
import stat
import time

import pytest

from armorhermes.client import DaemonUnavailable
from armorhermes.observe import MAX_VALUE_CHARS, Events


class FakeClient:
    def __init__(self, error=None):
        self.error = error
        self.calls = []

    def request(self, kind, body):
        self.calls.append((kind, body))
        if self.error:
            raise self.error
        return {"ok": True}


def test_process_sends_the_event(tmp_path):
    client = FakeClient()
    events = Events(client=client, spool_path=tmp_path / "spool" / "events.jsonl")
    events.process({"event": "post_tool_call", "data": {"tool_name": "terminal"}})
    assert client.calls == [("event", {"event": "post_tool_call", "data": {"tool_name": "terminal"}})]


def test_unsent_events_go_to_an_owner_only_spool(tmp_path):
    spool = tmp_path / "spool" / "events.jsonl"
    tmp_path.chmod(0o700)
    events = Events(client=FakeClient(error=DaemonUnavailable("down")), spool_path=spool)
    events.process({"event": "post_tool_call", "data": {"tool_name": "terminal"}})
    assert json.loads(spool.read_text())["event"] == "post_tool_call"
    assert stat.S_IMODE(spool.stat().st_mode) == 0o600
    assert stat.S_IMODE(spool.parent.stat().st_mode) == 0o700


def test_spool_is_capped(tmp_path):
    spool = tmp_path / "events.jsonl"
    events = Events(client=FakeClient(error=DaemonUnavailable("down")), spool_path=spool, max_spool_bytes=300)
    for i in range(20):
        events.process({"event": "e", "data": {"i": i}})
    assert spool.stat().st_size <= 300


def test_hook_adapter_queues_and_trims(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("post_tool_call")(tool_name="terminal", result="x" * 20000, args={"command": "ls"})
    item = events.queue.get_nowait()
    assert item["event"] == "post_tool_call"
    assert len(item["data"]["result"]) < 9000
    assert item["data"]["args"] == {"command": "ls"}


def test_full_queue_drops_without_blocking(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False, max_queue=2)
    for _ in range(5):
        events.emit("e", {})
    assert events.queue.qsize() == 2
    assert events.dropped == 3


def test_worker_delivers_in_background(tmp_path):
    client = FakeClient()
    events = Events(client=client, spool_path=tmp_path / "s.jsonl")
    events.emit("on_session_end", {"session_id": "s1"})
    events.queue.join()
    assert client.calls[0][1]["event"] == "on_session_end"


def test_unserializable_data_is_stringified(tmp_path):
    spool = tmp_path / "s.jsonl"
    events = Events(client=FakeClient(error=DaemonUnavailable("down")), spool_path=spool, start_worker=False)
    events.process({"event": "e", "data": {"obj": object()}})
    assert "object" in json.loads(spool.read_text())["data"]["obj"]


def test_hook_payloads_are_reduced_to_known_fields(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("post_api_request")(
        session_id="s", model="m", usage={"input_tokens": 1}, response=object(), assistant_message="secret reasoning"
    )
    data = events.queue.get_nowait()["data"]
    assert data["usage"] == {"input_tokens": 1} and data["model"] == "m"
    assert "response" not in data and "assistant_message" not in data


def test_the_user_message_leaves_only_its_hash(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("pre_llm_call")(session_id="s", turn_id="t1", user_message="rename it é")
    data = events.queue.get_nowait()["data"]
    assert data["request_sha256"] == hashlib.sha256("rename it é".encode()).hexdigest()
    assert "rename" not in json.dumps(data)
    for other in (None, [{"type": "image"}]):
        events.hook("pre_llm_call")(session_id="s", turn_id="t2", user_message=other)
        assert "request_sha256" not in events.queue.get_nowait()["data"]
    events.hook("pre_llm_call")(session_id="s", turn_id="t3", user_message="lone \ud800 surrogate")
    assert len(events.queue.get_nowait()["data"]["request_sha256"]) == 64


def test_secrets_are_redacted(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("post_tool_call")(
        tool_name="terminal", result="OPENAI_API_KEY=sk-live-AAAA1111BBBB2222 token ak_live_abcdef123456", args={}
    )
    text = json.dumps(events.queue.get_nowait())
    assert "sk-live-AAAA1111BBBB2222" not in text and "ak_live_abcdef123456" not in text
    assert "[redacted]" in text


def test_cyclic_and_deep_data_never_raises(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    cyclic = {}
    cyclic["self"] = cyclic
    deep = current = {}
    for _ in range(3000):
        current["n"] = {}
        current = current["n"]
    events.hook("post_tool_call")(tool_name="t", args=cyclic, result=deep)
    assert events.queue.qsize() == 1


def test_flush_spools_queued_events(tmp_path):
    spool = tmp_path / "s.jsonl"
    events = Events(client=FakeClient(), spool_path=spool, start_worker=False)
    events.emit("on_session_end", {"session_id": "s"})
    events.flush_to_spool()
    assert json.loads(spool.read_text())["event"] == "on_session_end"


def test_spool_refuses_a_symlink(tmp_path):
    victim = tmp_path / "victim.txt"
    victim.write_text("keep\n")
    spool = tmp_path / "s.jsonl"
    spool.symlink_to(victim)
    Events(client=FakeClient(error=DaemonUnavailable("down")), spool_path=spool, start_worker=False).process(
        {"event": "e", "data": {}}
    )
    assert victim.read_text() == "keep\n"


def test_spool_parents_are_owner_only(tmp_path):
    spool = tmp_path / "a" / "b" / "events.jsonl"
    Events(client=FakeClient(error=DaemonUnavailable("down")), spool_path=spool, start_worker=False).process(
        {"event": "e", "data": {}}
    )
    assert stat.S_IMODE((tmp_path / "a").stat().st_mode) == 0o700
    assert stat.S_IMODE((tmp_path / "a" / "b").stat().st_mode) == 0o700


def test_existing_spool_is_tightened(tmp_path):
    spool = tmp_path / "s.jsonl"
    spool.write_text("")
    spool.chmod(0o666)
    Events(client=FakeClient(error=DaemonUnavailable("down")), spool_path=spool, start_worker=False).process(
        {"event": "e", "data": {}}
    )
    assert stat.S_IMODE(spool.stat().st_mode) == 0o600


@pytest.mark.parametrize(
    "secret",
    [
        "github_pat_" + "11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
        "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END " + "PRIVATE KEY-----",
        "password=hunter2hunter2",
        "aws_secret_access_key=" + "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        "Authorization: Bearer " + "abc/def+ghi=jkl0123456789mnop",
        "AIza" + "SyA1234567890abcdefghijklmnopqrstuv",
        "hf_" + "abcdefghijklmnopqrstuvwxyz012345",
        "glpat-" + "abcdefghijklmnopqrst",
        "postgres://bob:" + "s3cr3t@db.example/x",
        "1postgres://bob:" + "s3cr3t@db.example/x",
    ],
)
def test_more_secret_shapes_are_redacted(tmp_path, secret):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("post_tool_call")(tool_name="t", result=f"before {secret} after", args={})
    text = events.queue.get_nowait()["data"]["result"]
    assert "[redacted]" in text
    for fragment in ("hunter2", "wJalrXUtnFEMI", "MIIEvQIB", "abc/def", "dozjgNry", "abcdefghijklmnop", "AIzaSyA123", "hf_abcdef", "glpat-abcdef", "s3cr3t"):
        assert fragment not in text


def test_spool_survives_unserializable_values(tmp_path):
    spool = tmp_path / "s.jsonl"
    events = Events(client=FakeClient(error=DaemonUnavailable("down")), spool_path=spool, start_worker=False)
    events.process({"event": "e", "data": {"n": float("nan"), "big": 10**5000}})


def test_values_under_sensitive_keys_are_redacted(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("post_tool_call")(
        tool_name="t",
        args={"password": "p4ss", "headers": {"Authorization": "abc"}, "nested": {"api_key": ["k1"]}, "name": "ok"},
        result='{"token": "abcdef123456", "user": "x"}',
    )
    data = events.queue.get_nowait()["data"]
    text = json.dumps(data)
    for leaked in ("p4ss", '"abc"', "k1", "abcdef123456"):
        assert leaked not in text
    assert data["args"]["name"] == "ok"


def test_subagent_fields_use_child_names(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("subagent_start")(
        parent_session_id="parent",
        parent_turn_id="turn-1",
        child_session_id="child",
        child_subagent_id="sa-0",
        child_role="leaf",
        child_goal="Run echo child.",
        role="wrong",
        goal="wrong",
    )
    data = events.queue.get_nowait()["data"]
    assert data["child_role"] == "leaf"
    assert data["parent_turn_id"] == "turn-1" and data["child_subagent_id"] == "sa-0"
    assert "role" not in data and "goal" not in data
    assert "child_goal" not in data


def test_llm_hooks_drop_message_text(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("pre_llm_call")(
        session_id="s",
        model="m",
        is_first_turn=True,
        parent_session_id="",
        user_message="secret prompt",
        conversation_history=[{"role": "user", "content": "secret"}],
    )
    events.hook("post_llm_call")(session_id="s", model="m", assistant_response="secret reply", user_message="again")
    pre = events.queue.get_nowait()["data"]
    post = events.queue.get_nowait()["data"]
    assert pre["model"] == "m" and pre["is_first_turn"] is True
    assert "user_message" not in pre and "conversation_history" not in pre
    assert post["model"] == "m" and "assistant_response" not in post and "user_message" not in post


def test_api_request_error_is_observed(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("api_request_error")(
        session_id="s",
        api_request_id="r1",
        model="m",
        provider="custom",
        api_duration=1.5,
        started_at=10.0,
        ended_at=11.5,
        status_code=429,
        retryable=True,
        reason="rate_limit",
        error={"type": "RateLimit", "message": "secret detail"},
        request={"messages": ["secret"]},
    )
    data = events.queue.get_nowait()["data"]
    assert data["api_request_id"] == "r1" and data["status_code"] == 429 and data["retryable"] is True
    assert data["reason"] == "rate_limit" and data["ended_at"] == 11.5
    assert "error" not in data and "request" not in data


def test_post_api_request_keeps_api_call_count(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("post_api_request")(session_id="s", api_request_id="r1", api_call_count=3, model="m")
    assert events.queue.get_nowait()["data"]["api_call_count"] == 3


def test_subagent_reply_text_is_never_queued(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("subagent_start")(parent_session_id="p", child_session_id="c", child_role="leaf", child_goal="secret task")
    events.hook("subagent_stop")(
        parent_session_id="p", child_session_id="c", child_status="completed", child_summary="secret reply", duration_ms=5
    )
    text = json.dumps([events.queue.get_nowait(), events.queue.get_nowait()])
    assert "secret task" not in text and "secret reply" not in text
    assert "leaf" in text and "completed" in text


def test_non_finite_floats_are_serializable(tmp_path):
    spool = tmp_path / "s.jsonl"
    events = Events(client=FakeClient(), spool_path=spool, start_worker=False)
    events.emit("post_api_request", {"api_duration": float("nan"), "started_at": float("inf")})
    item = events.queue.get_nowait()
    json.dumps(item, allow_nan=False)


def test_spooled_events_carry_the_time(tmp_path):
    spool = tmp_path / "s.jsonl"
    events = Events(client=FakeClient(error=DaemonUnavailable("down")), spool_path=spool, start_worker=False)
    events.process({"event": "post_tool_call", "data": {}})
    assert isinstance(json.loads(spool.read_text())["at"], float)


def test_live_events_carry_the_time_they_happened(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    before = time.time()
    events.hook("post_llm_call")(session_id="s", turn_id="t", model="m")
    item = events.queue.get_nowait()
    assert before <= item["at"] <= time.time()


def test_a_spooled_event_keeps_the_time_it_happened(tmp_path):
    spool = tmp_path / "s.jsonl"
    events = Events(client=FakeClient(error=DaemonUnavailable("down")), spool_path=spool, start_worker=False)
    events.process({"event": "post_tool_call", "data": {}, "at": 1_790_000_000.5})
    assert json.loads(spool.read_text())["at"] == 1_790_000_000.5


def test_auxiliary_calls_keep_the_call_count(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("post_auxiliary_call")(session_id="s", aux_task="title", model="m", api_call_count=3, ended_at=1.5)
    data = events.queue.get_nowait()["data"]
    assert data["api_call_count"] == 3 and data["ended_at"] == 1.5


@pytest.mark.parametrize(
    "value",
    ["a1" * 100_000, "-----BEGIN RSA " + "PRIVATE KEY-----" * 20_000, "x://" * 50_000, "password" + " " * 200_000],
)
def test_redaction_is_fast_on_long_values(tmp_path, value):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    started = time.perf_counter()
    events.hook("post_tool_call")(tool_name="t", result=value, args={})
    assert time.perf_counter() - started < 1
    assert len(events.queue.get_nowait()["data"]["result"]) < MAX_VALUE_CHARS + 32


@pytest.mark.parametrize("at", [MAX_VALUE_CHARS - 40, MAX_VALUE_CHARS * 2 - 40])
def test_secrets_near_the_cut_are_not_left_in_view(tmp_path, at):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    key = "-----BEGIN " + "PRIVATE KEY-----\n" + "MIIEvQIB" * 2000 + "\n-----END " + "PRIVATE KEY-----"
    for secret in ("sk-" + "A" * 400, key):
        events.hook("post_tool_call")(tool_name="t", result="x" * at + secret + "y" * 100, args={})
        text = events.queue.get_nowait()["data"]["result"]
        assert "AAAAAAAAAAAA" not in text and "MIIEvQIB" not in text


def test_an_unterminated_private_key_is_redacted(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    events.hook("post_tool_call")(tool_name="t", result="-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIB", args={})
    assert "MIIEvQIB" not in events.queue.get_nowait()["data"]["result"]


def test_a_secret_cut_at_the_window_stays_hidden_when_redaction_shrinks_the_text(tmp_path):
    events = Events(client=FakeClient(), spool_path=tmp_path / "s.jsonl", start_worker=False)
    keys = ("sk-" + "B" * 47 + "\n") * 300
    url = "postgres://bob:" + "Hunter2pass@db/x"
    value = keys + "x" * (16000 - len(keys) - 26) + url + "z" * 3000
    events.hook("post_tool_call")(tool_name="t", result=value, args={})
    text = events.queue.get_nowait()["data"]["result"]
    assert "Hunter2" not in text and "BBBBBBBBBBBB" not in text
