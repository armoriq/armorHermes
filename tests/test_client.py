import json
import socket
import threading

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


def echo_reply(request):
    return (json.dumps({"v": 1, "id": request["id"], "verdict": "allow"}) + "\n").encode()


def test_request_round_trip(sock_path):
    daemon = StubDaemon(sock_path, echo_reply)
    try:
        response = Client(sock_path).request("decide", {"tool": "terminal"})
    finally:
        daemon.close()
    assert response["verdict"] == "allow"
    sent = daemon.requests[0]
    assert sent["v"] == 1 and sent["kind"] == "decide" and sent["tool"] == "terminal" and sent["id"]


def test_missing_socket_is_unavailable(tmp_path):
    with pytest.raises(DaemonUnavailable):
        Client(tmp_path / "none.sock").request("decide", {})


def test_silent_daemon_times_out(sock_path):
    daemon = StubDaemon(sock_path, lambda request: None)
    try:
        with pytest.raises(DaemonUnavailable):
            Client(sock_path, reply_timeout=0.2).request("decide", {})
    finally:
        daemon.close()


@pytest.mark.parametrize(
    "raw",
    [
        b"not json\n",
        b'{"v": 1, "id": "someone-else", "verdict": "allow"}\n',
        b'{"v": 2, "id": "ID", "verdict": "allow"}\n',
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
            Client(sock_path, reply_timeout=0.5).request("decide", {})
    finally:
        daemon.close()


def test_body_cannot_override_envelope(sock_path):
    daemon = StubDaemon(sock_path, echo_reply)
    try:
        Client(sock_path).request("decide", {"v": 9, "id": "x", "kind": "evil"})
    finally:
        daemon.close()
    sent = daemon.requests[0]
    assert sent["v"] == 1 and sent["kind"] == "decide" and sent["id"] != "x"


def test_regular_file_at_socket_path_is_unavailable(tmp_path):
    path = tmp_path / "d.sock"
    path.write_text("not a socket")
    with pytest.raises(DaemonUnavailable):
        Client(path).request("decide", {})


def test_socket_in_a_world_writable_dir_is_unavailable(tmp_path_factory):
    directory = tmp_path_factory.mktemp("w")
    directory.chmod(0o777)
    daemon = StubDaemon(directory / "d.sock", echo_reply)
    try:
        with pytest.raises(DaemonUnavailable):
            Client(directory / "d.sock").request("decide", {})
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
            Client(sock_path, reply_timeout=0.3).request("decide", {})
        assert time.monotonic() - start < 0.6
    finally:
        daemon.close()


def test_missing_socket_is_reported_as_not_running(tmp_path):
    from armorhermes.client import DaemonNotRunning

    with pytest.raises(DaemonNotRunning):
        Client(tmp_path / "none.sock").request("decide", {})


def test_oversized_request_is_refused(sock_path):
    daemon = StubDaemon(sock_path, echo_reply)
    try:
        with pytest.raises(DaemonUnavailable):
            Client(sock_path).request("decide", {"args": {"data": "x" * (2 << 20)}})
    finally:
        daemon.close()
