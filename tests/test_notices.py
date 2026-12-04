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


def make(client, posture="enforce", backfill=None):
    posted = []
    return Banner(client=client, posture=lambda: posture, notify=posted.append, backfill=backfill), posted


def test_banner_comes_from_the_daemon_once_per_session():
    banner, posted = make(FakeClient({"text": "ArmorIQ: Block mode, workspace Acme."}))
    banner.on_session(session_id="s1", platform="cli")
    banner.on_session(session_id="s1", platform="cli")
    banner.on_session(session_id="s2", platform="cli")
    assert posted == ["ArmorIQ: Block mode, workspace Acme."] * 2


def test_banner_request_carries_session_and_platform():
    client = FakeClient({"text": "hi"})
    make(client)[0].on_session(session_id="s1", platform="telegram")
    assert client.calls == [("banner", {"ids": {"session_id": "s1"}, "platform": "telegram"})]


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
    banner, _posted = make(FakeClient({"text": "hi", "backfill": True}), backfill=done.set)
    banner.on_session(session_id="s1")
    banner.on_session(session_id="s2")
    assert done.wait(1.0)


def test_no_backfill_without_the_flag():
    import threading

    done = threading.Event()
    banner, _posted = make(FakeClient({"text": "hi"}), backfill=done.set)
    banner.on_session(session_id="s1")
    assert not done.wait(0.1)


def test_backfill_runs_only_once_even_with_new_sessions():

    calls = []
    banner, _posted = make(FakeClient({"text": "hi", "backfill": True}), backfill=lambda: calls.append(1))
    banner.on_session(session_id="s1")
    banner.on_session(session_id="s2")
    import time

    deadline = time.time() + 1.0
    while not calls and time.time() < deadline:
        time.sleep(0.01)
    assert calls == [1]
