import sqlite3
import sys
import types
from pathlib import Path
from typing import ClassVar

import pytest

from armorhermes.backfill import read_history, send_backfill


def make_db(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path / "state.db")
    try:
        conn.execute(
            "CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT, started_at REAL, input_tokens INTEGER, "
            "output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, "
            "estimated_cost_usd REAL, actual_cost_usd REAL, lineage_root TEXT)"
        )
        conn.commit()
    finally:
        conn.close()


def add_session(path: Path, **row) -> None:
    conn = sqlite3.connect(path / "state.db")
    try:
        cols = [
            "id", "model", "started_at", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens",
            "reasoning_tokens", "estimated_cost_usd", "actual_cost_usd", "lineage_root",
        ]
        values = {
            "model": "claude-sonnet-5",
            "started_at": 1_790_000_000.0,
            "input_tokens": 100,
            "output_tokens": 10,
            "cache_read_tokens": 3,
            "cache_write_tokens": 4,
            "reasoning_tokens": 2,
            "estimated_cost_usd": 0.01,
            "actual_cost_usd": 0.0,
            **row,
        }
        conn.execute(f"INSERT INTO sessions ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})", [values.get(c) for c in cols])
        conn.commit()
    finally:
        conn.close()


class FakeSessionDB:
    """The slice of hermes_state.SessionDB read_history uses, over a real SQLite file."""

    opens: ClassVar[list[tuple[Path, bool]]] = []
    fail: ClassVar[bool] = False

    def __init__(self, path=None, read_only=False):
        FakeSessionDB.opens.append((Path(path), read_only))
        if FakeSessionDB.fail:
            raise RuntimeError("locked or quarantined")
        self.conn = sqlite3.connect(path)

    gets: ClassVar[int] = 0
    listed: ClassVar[list[dict]] = []
    closed: ClassVar[int] = 0

    def list_sessions_rich(self, **kwargs):
        FakeSessionDB.listed.append(kwargs)
        cur = self.conn.execute("SELECT * FROM sessions ORDER BY started_at DESC LIMIT ?", (kwargs.get("limit", 20),))
        rows = []
        for row in cur.fetchall():
            entry = dict(zip([c[0] for c in cur.description], row))
            entry.pop("lineage_root", None)
            rows.append(entry)
        return rows

    def get_session(self, session_id):
        FakeSessionDB.gets += 1
        cur = self.conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,))
        row = cur.fetchone()
        if row is None:
            return None
        return dict(zip([c[0] for c in cur.description], row))

    def close(self):
        FakeSessionDB.closed += 1
        self.conn.close()


@pytest.fixture
def hermes(monkeypatch, tmp_path):
    FakeSessionDB.opens = []
    FakeSessionDB.fail = False
    FakeSessionDB.gets = 0
    FakeSessionDB.listed = []
    FakeSessionDB.closed = 0
    module = types.ModuleType("hermes_state")
    module.SessionDB = FakeSessionDB
    monkeypatch.setitem(sys.modules, "hermes_state", module)
    make_db(tmp_path)
    return tmp_path


class FakeClient:
    def __init__(self, accepted=1):
        self.accepted = accepted
        self.calls = []

    def request(self, kind, body):
        self.calls.append((kind, body))
        return {"accepted": self.accepted}


def test_read_history_returns_session_totals_newest_first(hermes):
    add_session(hermes, id="s1", started_at=1_790_000_000.0)
    add_session(hermes, id="s2", started_at=1_790_000_100.0, model="gpt-5.6-sol")
    rows = read_history(hermes)
    assert [r["id"] for r in rows] == ["s2", "s1"]
    s1 = rows[1]
    assert s1 == {
        "id": "s1",
        "started_at": 1_790_000_000.0,
        "model": "claude-sonnet-5",
        "input_tokens": 100,
        "output_tokens": 10,
        "cache_read_tokens": 3,
        "cache_write_tokens": 4,
        "reasoning_tokens": 2,
        "cost_usd": 0.01,
        "last_active": 1_790_000_000.0,
    }


def test_actual_cost_wins_over_the_estimate(hermes):
    add_session(hermes, id="s1", estimated_cost_usd=0.5, actual_cost_usd=0.25)
    assert read_history(hermes)[0]["cost_usd"] == 0.25


def test_the_reader_is_opened_read_only(hermes):
    read_history(hermes)
    assert FakeSessionDB.opens == [(hermes / "state.db", True)]


def test_the_list_row_is_used_without_one_read_per_session(hermes):
    add_session(hermes, id="s1")
    add_session(hermes, id="s2")
    read_history(hermes)
    assert FakeSessionDB.gets == 0


def test_a_failing_reader_returns_none_and_warns_once(hermes, caplog):
    from armorhermes import backfill

    backfill._warned = False
    FakeSessionDB.fail = True
    with caplog.at_level("WARNING"):
        assert read_history(hermes) is None
        assert read_history(hermes) is None
    assert len(FakeSessionDB.opens) == 2
    assert sum("history backfill" in r.message for r in caplog.records) == 1


def test_a_missing_db_returns_none(monkeypatch, tmp_path):
    from armorhermes import backfill

    backfill._warned = False
    module = types.ModuleType("hermes_state")
    module.SessionDB = FakeSessionDB
    monkeypatch.setitem(sys.modules, "hermes_state", module)
    FakeSessionDB.opens = []
    FakeSessionDB.fail = False
    assert read_history(tmp_path / "missing") is None


def test_a_session_with_no_tokens_is_skipped(hermes):
    add_session(hermes, id="empty", input_tokens=0, output_tokens=0, cache_read_tokens=0, cache_write_tokens=0, reasoning_tokens=0)
    assert read_history(hermes) == []


def _rows(n):
    return [
        {
            "id": f"s{i}",
            "started_at": 1_790_000_000.0 + i,
            "last_active": 1_790_000_000.0 + i,
            "model": "m",
            "input_tokens": 1,
            "output_tokens": 1,
            "cache_read_tokens": 0,
            "cache_write_tokens": 0,
            "reasoning_tokens": 0,
            "cost_usd": 0.0,
        }
        for i in range(n)
    ]


class BatchClient:
    def __init__(self, refuse_after=None):
        self.calls = []
        self.refuse_after = refuse_after

    def request(self, kind, body):
        self.calls.append((kind, body))
        if self.refuse_after is not None and len(self.calls) > self.refuse_after:
            return {"accepted": 0}
        return {"accepted": len(body["sessions"])}


def test_send_backfill_sends_every_row_in_batches_of_500_newest_first(tmp_path, monkeypatch):
    from armorhermes import backfill

    monkeypatch.setattr(backfill, "read_history", lambda *a, **k: _rows(1200))
    client = BatchClient()
    assert send_backfill(client, tmp_path, {"session_id": "s1"}, "tok-1") == 1200
    sizes = [len(body["sessions"]) for _kind, body in client.calls]
    assert sizes == [500, 500, 200]
    assert [body["final"] for _kind, body in client.calls] == [False, False, True]
    assert client.calls[0][1]["sessions"][0]["id"] == "s1199"
    assert all(kind == "backfill" and body["token"] == "tok-1" for kind, body in client.calls)


def test_send_backfill_stops_at_the_first_refused_batch(tmp_path, monkeypatch):
    from armorhermes import backfill

    monkeypatch.setattr(backfill, "read_history", lambda *a, **k: _rows(1200))
    client = BatchClient(refuse_after=1)
    assert send_backfill(client, tmp_path, {}, "tok-1") == 0
    assert len(client.calls) == 2



def test_send_backfill_is_silent_when_the_daemon_is_down(tmp_path, monkeypatch):
    from armorhermes import backfill

    monkeypatch.setattr(backfill, "read_history", lambda *a, **k: [{"id": "s1", "started_at": 1.0, "model": "m", "input_tokens": 1, "output_tokens": 1, "cache_read_tokens": 0, "cache_write_tokens": 0, "reasoning_tokens": 0, "cost_usd": 0.0}])

    class Down:
        def request(self, kind, body):
            raise ConnectionError("down")

    assert send_backfill(Down(), tmp_path, {}, "tok-1") == 0


def test_child_sessions_are_read_and_each_counts_once(hermes):
    add_session(hermes, id="root", started_at=1_790_000_000.0, input_tokens=100)
    add_session(hermes, id="cont", started_at=1_790_000_100.0, input_tokens=50)
    add_session(hermes, id="sub", started_at=1_790_000_200.0, input_tokens=30)
    rows = read_history(hermes)
    assert sorted((r["id"], r["input_tokens"]) for r in rows) == [("cont", 50), ("root", 100), ("sub", 30)]
    assert FakeSessionDB.listed[0]["include_children"] is True
    assert FakeSessionDB.closed == 1


def test_a_session_without_a_model_is_skipped(hermes):
    add_session(hermes, id="nomodel", model=None)
    add_session(hermes, id="ok")
    assert [r["id"] for r in read_history(hermes)] == ["ok"]


def test_against_the_real_hermes_reader(tmp_path):
    hermes_state = pytest.importorskip("hermes_state")
    db = hermes_state.SessionDB(tmp_path / "state.db")
    try:
        db.create_session("real-1", "cli", model="claude-sonnet-5")
    finally:
        db.close()
    assert isinstance(read_history(tmp_path), list)


def test_an_empty_history_sends_one_final_batch_so_it_is_not_read_again(tmp_path, monkeypatch):
    from armorhermes import backfill

    monkeypatch.setattr(backfill, "read_history", lambda *a, **k: [])
    client = BatchClient()
    assert send_backfill(client, tmp_path, {}, "tok-1") == 0
    assert client.calls == [("backfill", {"sessions": [], "ids": {}, "token": "tok-1", "final": True})]


def test_rows_the_service_would_refuse_are_not_sent(hermes):
    add_session(hermes, id="old", started_at=5.0)
    add_session(hermes, id="future", started_at=5_000_000_000.0)
    add_session(hermes, id="huge", cache_read_tokens=3_000_000_000)
    add_session(hermes, id="ok")
    assert [r["id"] for r in read_history(hermes)] == ["ok"]


def test_a_failed_read_sends_nothing_so_the_next_session_tries_again(tmp_path, monkeypatch):
    from armorhermes import backfill

    monkeypatch.setattr(backfill, "read_history", lambda *a, **k: None)
    client = BatchClient()
    assert send_backfill(client, tmp_path, {}, "tok-1") == 0
    assert client.calls == []


def test_half_token_counts_round_up_like_the_service(hermes):
    add_session(hermes, id="half", input_tokens=2.5, output_tokens=0.5)
    row = read_history(hermes)[0]
    assert (row["input_tokens"], row["output_tokens"]) == (3, 1)
