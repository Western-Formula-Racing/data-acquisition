"""
Unit tests for the status HTTP server — in particular /sync-cloud.

These tests verify:
  • /sync-cloud passes the correct cwd to subprocess.run (project root, not status/)
  • Successful cloud sync returns HTTP 200
  • Failed cloud sync returns HTTP 500 with the subprocess stderr
  • Unknown endpoints return 404
  • /set-time returns 403 when SET_TIME_ENABLED=false
"""

import json
import os
import subprocess
import tempfile
import threading
import time
from http.client import HTTPConnection
from unittest.mock import patch, MagicMock

import pytest


# ── Handler mock ───────────────────────────────────────────────────────────────

class _MockHandler:
    """
    Minimal stand-in for StatusHTTPRequestHandler with just the machinery
    needed to test _handle_sync_cloud and do_POST.
    """

    def __init__(self):
        self.path = "/sync-cloud"
        self._headers = {}
        self._body = b""
        self._response_code = None
        self._response_headers = {}
        self._response_body = b""
        self.log_message = MagicMock()
        self._json_response_code = None
        self._json_response_body = None

    def send_response(self, code):
        self._response_code = code

    def send_header(self, name, value):
        self._response_headers[name] = value

    def end_headers(self):
        pass

    @property
    def headers(self):
        return self._headers

    @headers.setter
    def headers(self, value):
        self._headers = value

    def _json_response(self, code, payload):
        self._json_response_code = code
        self._json_response_body = payload
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode())

    @property
    def rfile(self):
        rfile = MagicMock()
        rfile.read = lambda n=0: self._body
        return rfile

    @property
    def wfile(self):
        wfile = MagicMock()
        wfile.write = MagicMock()
        return wfile

    # Proxy headers.get to the underlying dict
    def get_header(self, key, default=None):
        return self._headers.get(key, default)


# ── Tests ─────────────────────────────────────────────────────────────────────


def test_load_health_snapshot_valid_file(tmp_path, monkeypatch):
    """A fresh health file should be returned with computed top-level health."""
    from src import status_server

    health_file = tmp_path / "health.json"
    health_file.write_text(json.dumps({
        "producer_ts": time.time(),
        "uptime_s": 12,
        "components": {
            "udp_listener": {"status": "ok", "detail": None},
            "redis": {"status": "ok", "detail": None},
            "websocket_bridge": {"status": "warn", "clients": None, "detail": "client count unavailable"},
        },
        "car": {"seen_s_ago": None, "ip": "10.71.1.10", "alivable": False},
        "stats": {"received": 1},
    }))
    monkeypatch.setattr(status_server, "HEALTH_FILE", str(health_file))
    monkeypatch.setattr(status_server, "HEALTH_STALE_SECONDS", 5)

    payload = status_server._load_health_snapshot()

    assert payload["healthy"] is True
    assert payload["overall"] == "ok"
    assert payload["stale"] is False
    assert payload["stats"]["received"] == 1


def test_load_health_snapshot_missing_file_returns_unknown(tmp_path, monkeypatch):
    """Missing health file should not crash the endpoint."""
    from src import status_server

    monkeypatch.setattr(status_server, "HEALTH_FILE", str(tmp_path / "missing-health.json"))

    payload = status_server._load_health_snapshot()

    assert payload["healthy"] is False
    assert payload["overall"] == "unknown"
    assert payload["components"]["udp_listener"]["status"] == "unknown"


def test_load_health_snapshot_malformed_file_returns_unknown(tmp_path, monkeypatch):
    """Partial health JSON should return an unknown snapshot."""
    from src import status_server

    health_file = tmp_path / "health.json"
    health_file.write_text('{"producer_ts":')
    monkeypatch.setattr(status_server, "HEALTH_FILE", str(health_file))

    payload = status_server._load_health_snapshot()

    assert payload["healthy"] is False
    assert payload["overall"] == "unknown"
    assert "invalid JSON" in payload["detail"]


def test_load_health_snapshot_stale_file_marks_udp_error(tmp_path, monkeypatch):
    """A stale producer timestamp must not keep the system looking healthy."""
    from src import status_server

    health_file = tmp_path / "health.json"
    health_file.write_text(json.dumps({
        "producer_ts": time.time() - 60,
        "components": {
            "udp_listener": {"status": "ok", "detail": None},
            "redis": {"status": "ok", "detail": None},
        },
    }))
    monkeypatch.setattr(status_server, "HEALTH_FILE", str(health_file))
    monkeypatch.setattr(status_server, "HEALTH_STALE_SECONDS", 5)

    payload = status_server._load_health_snapshot()

    assert payload["healthy"] is False
    assert payload["stale"] is True
    assert payload["components"]["udp_listener"]["status"] == "error"


def test_unknown_endpoint_returns_404():
    """Any unknown path should return 404."""
    from src.status_server import StatusHTTPRequestHandler

    handler = _MockHandler()
    handler.path = "/completely-unknown"
    response_codes = []

    def capture_response(code):
        response_codes.append(code)

    with patch.object(StatusHTTPRequestHandler, "__init__", lambda self, *a, **kw: None):
        h = object.__new__(StatusHTTPRequestHandler)
        h.log_message = MagicMock()
        h.path = "/completely-unknown"
        h.send_response = capture_response
        h.end_headers = MagicMock()
        h.do_POST()

    assert response_codes == [404], f"Expected 404, got {response_codes}"


# ── DBC upload, info and restore (a base station's Settings uses these) ────────

_DBC_A = b'VERSION ""\n\nBU_: VCU\n\nBO_ 100 First: 8 VCU\n SG_ Speed : 0|16@1+ (1,0) [0|0] "rpm" Vector__XXX\n'
_DBC_B = b'VERSION ""\n\nBU_: VCU\n\nBO_ 200 Second: 8 VCU\n SG_ Volts : 0|16@1+ (0.1,0) [0|0] "V" Vector__XXX\n\nBO_ 201 Third: 8 VCU\n'


@pytest.fixture
def dbc_server(tmp_path, monkeypatch):
    """A real status server on a free port, writing its DBC into tmp_path."""
    from src import status_server

    monkeypatch.setattr(status_server, "DBC_UPLOAD_PATH", str(tmp_path / "active.dbc"))
    server = status_server.StatusTCPServer(("127.0.0.1", 0), status_server.StatusHTTPRequestHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def request(method, path, body=None):
        conn = HTTPConnection("127.0.0.1", server.server_address[1], timeout=10)
        conn.request(method, path, body=body)
        res = conn.getresponse()
        payload = json.loads(res.read() or b"{}")
        conn.close()
        return res.status, payload

    yield request, tmp_path
    server.shutdown()
    server.server_close()


def test_dbc_upload_installs_a_readable_file_with_its_name(dbc_server):
    request, tmp_path = dbc_server

    status, payload = request("POST", "/dbc-upload?name=car%20v2.dbc", _DBC_A)

    assert status == 200, payload
    assert (tmp_path / "active.dbc").read_bytes() == _DBC_A
    # PECAN's nginx serves this folder as another user, so a 0600 temp file would 403.
    assert (tmp_path / "active.dbc").stat().st_mode & 0o777 == 0o644
    current = payload["dbc"]["current"]
    assert current["name"] == "car v2.dbc"
    assert current["messages"] == 1
    assert current["size"] == len(_DBC_A)
    assert payload["dbc"]["previous"] is None
    assert not [p.name for p in tmp_path.iterdir() if p.name.startswith(".upload-")]


def test_dbc_upload_rejects_a_file_that_is_not_a_dbc(dbc_server):
    request, tmp_path = dbc_server
    request("POST", "/dbc-upload?name=good.dbc", _DBC_A)

    status, payload = request("POST", "/dbc-upload?name=notes.txt", b"just some notes\n")

    assert status == 400
    assert "isn't a DBC" in payload["error"]
    assert (tmp_path / "active.dbc").read_bytes() == _DBC_A


def test_dbc_upload_rejects_an_empty_body(dbc_server):
    request, _ = dbc_server

    status, _payload = request("POST", "/dbc-upload", b"")

    assert status == 400


def test_dbc_upload_rejects_an_oversized_file(dbc_server, monkeypatch):
    from src import status_server

    request, tmp_path = dbc_server
    monkeypatch.setattr(status_server, "DBC_MAX_BYTES", 16)

    status, _payload = request("POST", "/dbc-upload", _DBC_A)

    assert status == 413
    assert not (tmp_path / "active.dbc").exists()


def test_dbc_upload_keeps_the_previous_file_and_restore_swaps_them(dbc_server):
    request, tmp_path = dbc_server
    request("POST", "/dbc-upload?name=old.dbc", _DBC_A)
    _status, payload = request("POST", "/dbc-upload?name=new.dbc", _DBC_B)

    assert payload["dbc"]["current"]["name"] == "new.dbc"
    assert payload["dbc"]["current"]["messages"] == 2
    assert payload["dbc"]["previous"]["name"] == "old.dbc"

    status, payload = request("POST", "/dbc-restore")

    assert status == 200
    assert (tmp_path / "active.dbc").read_bytes() == _DBC_A
    assert payload["dbc"]["current"]["name"] == "old.dbc"
    assert payload["dbc"]["previous"]["name"] == "new.dbc"


def test_dbc_restore_without_a_previous_file_returns_404(dbc_server):
    request, _ = dbc_server
    request("POST", "/dbc-upload?name=only.dbc", _DBC_A)

    status, _payload = request("POST", "/dbc-restore")

    assert status == 404


def test_dbc_info_names_a_file_installed_without_an_upload(dbc_server):
    request, tmp_path = dbc_server
    (tmp_path / "active.dbc").write_bytes(_DBC_B)

    status, payload = request("GET", "/dbc-info")

    assert status == 200
    assert payload["current"]["name"] == "active.dbc"
    assert payload["current"]["messages"] is None
    assert payload["current"]["size"] == len(_DBC_B)

    _status, payload = request("POST", "/dbc-upload?name=new.dbc", _DBC_A)

    assert payload["dbc"]["previous"]["name"] == "active.dbc"


def test_dbc_upload_name_cannot_carry_a_path(dbc_server):
    request, _ = dbc_server

    _status, payload = request("POST", "/dbc-upload?name=..%2F..%2Fetc%2Fcar.dbc", _DBC_A)

    assert payload["dbc"]["current"]["name"] == "car.dbc"
