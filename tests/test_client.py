import hashlib
import hmac
import json
import os
import socket
import tempfile
import threading
from pathlib import Path

import pytest

from armorhermes.client import Client, DaemonUnavailable


class StubDaemon:
    def __init__(self, path, reply):
        self.path = str(path)
        self.reply = reply
        self.requests = []
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(self.path)
        self.server.listen(4)
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self):
        while True:
            try:
                conn, _ = self.server.accept()
            except OSError:
                return
            with conn:
                data = b""
                while not data.endswith(b"\n"):
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                request = json.loads(data)
                self.requests.append(request)
                answer = self.reply(request)
                if answer is not None:
                    conn.sendall(answer)

    def close(self):
        self.server.close()


@pytest.fixture
def sock_path(tmp_path_factory):
    return tmp_path_factory.mktemp("s") / "d.sock"


KEY = "ab" * 32


def envelope(request_id, body, key=None, mac=None):
    text = json.dumps(body)
    frame = {"v": 1, "id": request_id, "body": text}
    if key is not None:
        frame["mac"] = hmac.new(bytes.fromhex(key), f"{request_id}\n{text}".encode(), hashlib.sha256).hexdigest()
    if mac is not None:
        frame["mac"] = mac
    return (json.dumps(frame) + "\n").encode()


def write_key(path, text=KEY, mode=0o600):
    path.write_text(text)
    os.chmod(path, mode)
    return path


KEY_PATH = write_key(Path(tempfile.mkdtemp()) / "daemon.key")


def echo_reply(request):
    return envelope(request["id"], {"verdict": "allow"}, key=KEY)


def test_request_round_trip(sock_path):
    daemon = StubDaemon(sock_path, echo_reply)
    try:
        response = Client(sock_path, key_path=KEY_PATH).request("decide", {"tool": "terminal"})
    finally:
        daemon.close()
    assert response["verdict"] == "allow"
    sent = daemon.requests[0]
    assert sent["v"] == 1 and sent["kind"] == "decide" and sent["tool"] == "terminal" and sent["id"]


def test_missing_socket_is_unavailable(tmp_path):
    with pytest.raises(DaemonUnavailable):
        Client(tmp_path / "none.sock", key_path=KEY_PATH).request("decide", {})


def test_silent_daemon_times_out(sock_path):
    daemon = StubDaemon(sock_path, lambda request: None)
    try:
        with pytest.raises(DaemonUnavailable):
            Client(sock_path, key_path=KEY_PATH, reply_timeout=0.2).request("decide", {})
    finally:
        daemon.close()


@pytest.mark.parametrize(
    "raw",
    [
        b"not json\n",
        b'{"v": 1, "id": "someone-else", "body": "{}"}\n',
        b'{"v": 2, "id": "ID", "body": "{}"}\n',
        b'{"v": 1, "id": "ID", "verdict": "allow"}\n',
        b'{"v": 1, "id": "ID", "body": "[1]"}\n',
        b'{"v": 1, "id": "ID", "body": "not json"}\n',
        b'["v", 1]\n',
        b"",
    ],
)
def test_bad_replies_are_unavailable(sock_path, raw):
    def reply(request):
        return raw.replace(b"ID", request["id"].encode())

    daemon = StubDaemon(sock_path, reply)
    try:
        with pytest.raises(DaemonUnavailable):
            Client(sock_path, key_path=KEY_PATH, reply_timeout=0.5).request("decide", {})
    finally:
        daemon.close()


def test_body_cannot_override_envelope(sock_path):
    daemon = StubDaemon(sock_path, echo_reply)
    try:
        Client(sock_path, key_path=KEY_PATH).request("decide", {"v": 9, "id": "x", "kind": "evil"})
    finally:
        daemon.close()
    sent = daemon.requests[0]
    assert sent["v"] == 1 and sent["kind"] == "decide" and sent["id"] != "x"


def test_regular_file_at_socket_path_is_unavailable(tmp_path):
    path = tmp_path / "d.sock"
    path.write_text("not a socket")
    with pytest.raises(DaemonUnavailable):
        Client(path, key_path=KEY_PATH).request("decide", {})


def test_socket_in_a_world_writable_dir_is_unavailable(tmp_path_factory):
    directory = tmp_path_factory.mktemp("w")
    directory.chmod(0o777)
    daemon = StubDaemon(directory / "d.sock", echo_reply)
    try:
        with pytest.raises(DaemonUnavailable):
            Client(directory / "d.sock", key_path=KEY_PATH).request("decide", {})
    finally:
        daemon.close()
        directory.chmod(0o700)


def test_slow_drip_reply_hits_the_total_deadline(sock_path):
    import time

    def drip(request):
        body = (json.dumps({"v": 1, "id": request["id"], "verdict": "allow"}) + "\n").encode()
        return body

    class Drip(StubDaemon):
        def _serve(self):
            while True:
                try:
                    conn, _ = self.server.accept()
                except OSError:
                    return
                with conn:
                    conn.recv(65536)
                    try:
                        for byte in b'{"v": 1':
                            conn.sendall(bytes([byte]))
                            time.sleep(0.1)
                    except OSError:
                        pass

    daemon = Drip(sock_path, drip)
    try:
        start = time.monotonic()
        with pytest.raises(DaemonUnavailable):
            Client(sock_path, key_path=KEY_PATH, reply_timeout=0.3).request("decide", {})
        assert time.monotonic() - start < 0.6
    finally:
        daemon.close()


def test_missing_socket_is_reported_as_not_running(tmp_path):
    from armorhermes.client import DaemonNotRunning

    with pytest.raises(DaemonNotRunning):
        Client(tmp_path / "none.sock", key_path=KEY_PATH).request("decide", {})


def test_oversized_request_is_refused(sock_path):
    daemon = StubDaemon(sock_path, echo_reply)
    try:
        with pytest.raises(DaemonUnavailable):
            Client(sock_path, key_path=KEY_PATH).request("decide", {"args": {"data": "x" * (2 << 20)}})
    finally:
        daemon.close()


def ask(sock_path, reply, key_path):
    daemon = StubDaemon(sock_path, reply)
    try:
        return Client(sock_path, reply_timeout=0.5, key_path=key_path).request("decide", {})
    finally:
        daemon.close()


def test_signed_reply_is_accepted(sock_path, tmp_path):
    key = write_key(tmp_path / "daemon.key")
    assert ask(sock_path, lambda r: envelope(r["id"], {"verdict": "allow"}, key=KEY), key) == {"verdict": "allow"}


def test_with_no_key_every_reply_is_refused(sock_path, tmp_path):
    with pytest.raises(DaemonUnavailable):
        ask(sock_path, echo_reply, tmp_path / "daemon.key")
    with pytest.raises(DaemonUnavailable):
        ask(sock_path.with_name("e.sock"), lambda r: envelope(r["id"], {"verdict": "allow"}, key=KEY), tmp_path / "daemon.key")


@pytest.mark.parametrize(
    "reply",
    [
        lambda r: envelope(r["id"], {"verdict": "allow"}),
        lambda r: envelope(r["id"], {"verdict": "allow"}, mac="00" * 32),
        lambda r: envelope(r["id"], {"verdict": "allow"}, key="cd" * 32),
        lambda r: envelope(r["id"], {"verdict": "allow"}, mac=json.loads(envelope("other-request", {"verdict": "allow"}, key=KEY))["mac"]),
    ],
)
def test_once_the_key_exists_unsigned_or_wrongly_signed_replies_are_refused(sock_path, tmp_path, reply):
    key = write_key(tmp_path / "daemon.key")
    with pytest.raises(DaemonUnavailable):
        ask(sock_path, reply, key)


@pytest.mark.parametrize("text,mode", [(KEY, 0o644), ("short", 0o600), ("zz" * 32, 0o600)])
def test_a_key_other_users_can_read_or_a_bad_key_is_refused(sock_path, tmp_path, text, mode):
    key = write_key(tmp_path / "daemon.key", text, mode)
    with pytest.raises(DaemonUnavailable):
        ask(sock_path, lambda r: envelope(r["id"], {"verdict": "allow"}, key=KEY), key)


def test_a_symlinked_key_is_refused(sock_path, tmp_path):
    real = write_key(tmp_path / "real.key")
    link = tmp_path / "daemon.key"
    link.symlink_to(real)
    with pytest.raises(DaemonUnavailable):
        ask(sock_path, lambda r: envelope(r["id"], {"verdict": "allow"}, key=KEY), link)


def signed_raw(request_id, text, key=KEY):
    mac = hmac.new(bytes.fromhex(key), f"{request_id}\n{text}".encode(), hashlib.sha256).hexdigest()
    return (json.dumps({"v": 1, "id": request_id, "body": text, "mac": mac}) + "\n").encode()


@pytest.mark.parametrize("text", ["[1]", "not json", "null"])
def test_a_signed_body_that_is_not_an_object_is_refused(sock_path, tmp_path, text):
    key = write_key(tmp_path / "daemon.key")
    with pytest.raises(DaemonUnavailable):
        ask(sock_path, lambda r: signed_raw(r["id"], text), key)


def test_a_mac_over_another_body_is_refused(sock_path, tmp_path):
    key = write_key(tmp_path / "daemon.key")

    def swapped(r):
        good = json.loads(signed_raw(r["id"], json.dumps({"verdict": "allow"})))
        return (json.dumps({**good, "body": json.dumps({"verdict": "deny", "message": "x"})}) + "\n").encode()

    with pytest.raises(DaemonUnavailable):
        ask(sock_path, swapped, key)


@pytest.mark.parametrize(
    "frame",
    [
        lambda r: {"v": 1, "id": r["id"], "body": "{}", "mac": "\u00e9" * 64},
        lambda r: {"v": 1, "id": r["id"], "body": "\ud800", "mac": "00" * 32},
    ],
)
def test_odd_mac_or_body_text_is_unavailable_not_a_crash(sock_path, tmp_path, frame):
    key = write_key(tmp_path / "daemon.key")
    with pytest.raises(DaemonUnavailable):
        ask(sock_path, lambda r: (json.dumps(frame(r)) + "\n").encode(), key)


def test_a_fifo_key_does_not_hang(sock_path, tmp_path):
    key = tmp_path / "daemon.key"
    os.mkfifo(key, 0o600)
    with pytest.raises(DaemonUnavailable):
        ask(sock_path, lambda r: signed_raw(r["id"], "{}"), key)


def test_a_deeply_nested_reply_is_unavailable(sock_path, tmp_path):
    key = write_key(tmp_path / "daemon.key")
    with pytest.raises(DaemonUnavailable):
        ask(sock_path, lambda r: ("[" * 200_000 + "]" * 200_000 + "\n").encode(), key)


def test_a_command_request_is_signed_with_the_key(sock_path):
    daemon = StubDaemon(sock_path, echo_reply)
    try:
        Client(sock_path, key_path=KEY_PATH).request("command", {"text": "default allow", "ids": {"session_id": "s1"}})
        Client(sock_path, key_path=KEY_PATH).request("decide", {"tool": "terminal"})
    finally:
        daemon.close()
    command, decide = daemon.requests
    message = json.dumps(["request", command["id"], "command", "default allow", "s1", ""], ensure_ascii=False, separators=(",", ":"))
    expected = hmac.new(bytes.fromhex(KEY), message.encode(), hashlib.sha256).hexdigest()
    assert command["auth"] == expected
    assert "auth" not in decide


def test_a_banner_signs_its_org_claim(sock_path):
    daemon = StubDaemon(sock_path, echo_reply)
    try:
        org = {"locked": True, "telemetry": True}
        Client(sock_path, key_path=KEY_PATH).request("banner", {"ids": {"session_id": "s1"}, "org": org})
        Client(sock_path, key_path=KEY_PATH).request("event", {"event": "pre_llm_call", "data": {"session_id": "s1", "turn_id": 7, "request_sha256": "ab"}})
    finally:
        daemon.close()
    banner = daemon.requests[0]
    message = json.dumps(["request", banner["id"], "banner", "", "s1", "", "locked", "telemetry"], ensure_ascii=False, separators=(",", ":"))
    assert banner["auth"] == hmac.new(bytes.fromhex(KEY), message.encode(), hashlib.sha256).hexdigest()
    event = daemon.requests[1]
    message = json.dumps(["request", event["id"], "event", "", "", "", "pre_llm_call", "s1", "", "ab"], separators=(",", ":"))
    assert event["auth"] == hmac.new(bytes.fromhex(KEY), message.encode(), hashlib.sha256).hexdigest()


def test_a_banner_without_a_key_is_still_sent_unsigned(sock_path, tmp_path):
    daemon = StubDaemon(sock_path, echo_reply)
    try:
        # The reply cannot be checked without the key either, so the call itself fails after sending.
        with pytest.raises(DaemonUnavailable):
            Client(sock_path, key_path=tmp_path / "missing.key").request("banner", {"ids": {"session_id": "s1"}, "org": {"telemetry": True}})
    finally:
        daemon.close()
    assert daemon.requests and "auth" not in daemon.requests[0]


def test_a_command_body_cannot_supply_its_own_auth(sock_path):
    daemon = StubDaemon(sock_path, echo_reply)
    try:
        Client(sock_path, key_path=KEY_PATH).request("command", {"text": "yes", "auth": "0" * 64})
    finally:
        daemon.close()
    assert daemon.requests[0]["auth"] != "0" * 64


def test_a_command_with_no_key_is_not_sent(sock_path, tmp_path):
    daemon = StubDaemon(sock_path, echo_reply)
    try:
        with pytest.raises(DaemonUnavailable):
            Client(sock_path, key_path=tmp_path / "missing.key").request("command", {"text": "yes"})
    finally:
        daemon.close()
    assert daemon.requests == []
