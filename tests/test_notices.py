from armorhermes.client import DaemonUnavailable
from armorhermes.notices import DIRECTIVE, Banner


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


def make(client, posture="enforce", backfill=None, home=None, org=None):
    posted = []
    return Banner(client=client, posture=lambda: posture, notify=posted.append, backfill=backfill, home=home or (lambda: __import__("pathlib").Path("/tmp/hermes-home")), org=org), posted


def test_banner_comes_from_the_daemon_once_per_session():
    banner, posted = make(FakeClient({"text": "ArmorIQ: Block mode, workspace Acme."}))
    banner.on_session(session_id="s1", platform="cli")
    banner.on_session(session_id="s1", platform="cli")
    banner.on_session(session_id="s2", platform="cli")
    assert posted == ["ArmorIQ: Block mode, workspace Acme."] * 2


def test_banner_request_carries_session_and_platform():
    client = FakeClient({"text": "hi"})
    make(client)[0].on_session(session_id="s1", platform="telegram")
    assert client.calls == [("banner", {"ids": {"session_id": "s1"}, "platform": "telegram", "org": {"locked": False, "telemetry": False}})]


def test_empty_daemon_banner_posts_nothing():
    banner, posted = make(FakeClient({"text": ""}))
    banner.on_session(session_id="s1")
    assert posted == []


def test_fallback_banner_when_daemon_is_down_and_never_set_up():
    banner, posted = make(FakeClient(error=DaemonUnavailable("down")), posture="monitor")
    banner.on_session(session_id="s1")
    assert len(posted) == 1 and "monitor" in posted[0].lower()


def test_fallback_banner_when_daemon_is_down_in_block_mode():
    banner, posted = make(FakeClient(error=RuntimeError("x")), posture="enforce")
    banner.on_session(session_id="s1")
    assert "not running" in posted[0] and "blocked" in posted[0]


def test_banner_never_raises_when_notify_fails():
    def broken(text):
        raise RuntimeError("no session")

    Banner(client=FakeClient({"text": "x"}), posture=lambda: "enforce", notify=broken).on_session(session_id="s1")


def test_directive_names_the_plan_tool_and_tool_search():
    assert "armoriq_register_intent_plan" in DIRECTIVE and "tool_search" in DIRECTIVE


def test_banner_memory_is_bounded():
    banner, _posted = make(FakeClient({"text": "x"}))
    for i in range(5000):
        banner.on_session(session_id=f"s{i}")
    assert len(banner._seen) <= 1024


def test_backfill_starts_once_when_the_daemon_asks():
    import threading

    done = threading.Event()
    banner, _posted = make(FakeClient({"text": "hi", "backfill": True, "backfillToken": "tok-1"}), backfill=lambda *a: done.set())
    banner.on_session(session_id="s1")
    banner.on_session(session_id="s2")
    assert done.wait(1.0)


def test_no_backfill_without_the_flag():
    import threading

    done = threading.Event()
    banner, _posted = make(FakeClient({"text": "hi"}), backfill=lambda *a: done.set())
    banner.on_session(session_id="s1")
    assert not done.wait(0.1)


def test_backfill_runs_only_once_even_with_new_sessions():

    calls = []
    banner, _posted = make(FakeClient({"text": "hi", "backfill": True, "backfillToken": "tok-1"}), backfill=lambda *a: calls.append(1) or 1)
    banner.on_session(session_id="s1")
    banner.on_session(session_id="s2")
    import time

    deadline = time.time() + 1.0
    while not calls and time.time() < deadline:
        time.sleep(0.01)
    assert calls == [1]


def test_backfill_receives_the_banner_token():
    import threading

    got = []
    done = threading.Event()

    def backfill(token, home):
        got.append(token)
        done.set()
        return 1

    banner, _posted = make(FakeClient({"text": "hi", "backfill": True, "backfillToken": "tok-1"}), backfill=backfill)
    banner.on_session(session_id="s1")
    assert done.wait(1.0)
    assert got == ["tok-1"]


def test_backfill_needs_a_token():
    import threading

    done = threading.Event()
    banner, _posted = make(FakeClient({"text": "hi", "backfill": True}), backfill=lambda token, home: done.set())
    banner.on_session(session_id="s1")
    assert not done.wait(0.1)


def test_the_same_token_runs_once_and_a_new_token_runs_again():
    import time

    got = []

    def backfill(token, home):
        got.append(token)
        return 1

    banner, _posted = make(FakeClient({"text": "hi", "backfill": True, "backfillToken": "t1"}), backfill=backfill)
    banner.on_session(session_id="s1")
    banner.on_session(session_id="s2")
    deadline = time.time() + 1.0
    while len(got) < 1 and time.time() < deadline:
        time.sleep(0.01)
    assert got == ["t1"]

    banner.client = FakeClient({"text": "hi", "backfill": True, "backfillToken": "t2"})
    banner.on_session(session_id="s3")
    deadline = time.time() + 1.0
    while len(got) < 2 and time.time() < deadline:
        time.sleep(0.01)
    assert got == ["t1", "t2"]


def test_a_failed_backfill_is_retried_with_the_same_token():
    import time

    calls = []

    def backfill(token, home):
        calls.append(token)
        return 0

    banner, _posted = make(FakeClient({"text": "hi", "backfill": True, "backfillToken": "t1"}), backfill=backfill)
    banner.on_session(session_id="s1")
    deadline = time.time() + 1.0
    while len(calls) < 1 and time.time() < deadline:
        time.sleep(0.01)
    banner.on_session(session_id="s2")
    deadline = time.time() + 1.0
    while len(calls) < 2 and time.time() < deadline:
        time.sleep(0.01)
    assert calls == ["t1", "t1"]


def test_a_thread_that_cannot_start_does_not_break_the_banner(monkeypatch):
    from armorhermes import notices

    class Boom:
        def __init__(self, *a, **k):
            raise RuntimeError("no threads")

    monkeypatch.setattr(notices.threading, "Thread", Boom)
    banner, posted = make(FakeClient({"text": "still fine", "backfill": True, "backfillToken": "t1"}), backfill=lambda *a: 1)
    banner.on_session(session_id="s1")
    assert posted == ["still fine"]


def test_backfill_reads_the_home_of_the_calling_thread():
    import threading
    from pathlib import Path

    got = []
    done = threading.Event()

    def backfill(token, home):
        got.append((token, home))
        done.set()
        return 1

    banner, _posted = make(
        FakeClient({"text": "hi", "backfill": True, "backfillToken": "t1"}),
        backfill=backfill,
        home=lambda: Path("/profiles/work"),
    )
    banner.on_session(session_id="s1")
    assert done.wait(1.0)
    assert got == [("t1", Path("/profiles/work"))]


def test_a_slow_backfill_does_not_delay_the_session_hook():
    import threading
    import time

    release = threading.Event()
    banner, posted = make(
        FakeClient({"text": "hi", "backfill": True, "backfillToken": "t1"}),
        backfill=lambda token, home: (release.wait(2.0), 1)[1],
    )
    started = time.time()
    banner.on_session(session_id="s1")
    assert time.time() - started < 0.5
    assert posted == ["hi"]
    release.set()


def test_a_backfill_flag_that_is_not_true_starts_nothing():
    import threading

    done = threading.Event()
    banner, _posted = make(FakeClient({"text": "hi", "backfill": "yes", "backfillToken": "t"}), backfill=lambda *a: done.set())
    banner.on_session(session_id="s1")
    assert not done.wait(0.1)


def test_banner_carries_the_managed_org_state():
    client = FakeClient({"text": "hi"})
    make(client, org=lambda: {"locked": True, "telemetry": True})[0].on_session(session_id="s1", platform="cli")
    assert client.calls[0][1]["org"] == {"locked": True, "telemetry": True}


def test_a_broken_org_read_sends_no_lock():
    def broken():
        raise RuntimeError("no")

    client = FakeClient({"text": "hi"})
    make(client, org=broken)[0].on_session(session_id="s1", platform="cli")
    assert client.calls[0][1]["org"] == {"locked": False, "telemetry": False}
