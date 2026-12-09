#!/usr/bin/env python3
"""
Simple HTTP server to serve the status monitoring page.
Runs on port 8080 and serves static files from the status/ directory.

Extra endpoints:
  POST /set-time   {"time": "2026-03-22T14:35:00"}
      Sets the RPi system clock via `date -s`.
      Works because the telemetry container runs with privileged: true,
      which allows setting the host kernel clock from inside the container.
  GET  /dbc-info
      The DBC in DBC_UPLOAD_PATH and the one it replaced.
  POST /dbc-upload?name=car.dbc   (body: the DBC file)
      Checks the file is a DBC, keeps the current one as the previous, then replaces it.
  POST /dbc-restore
      Swaps the current DBC with the previous one.
  POST /dbc-use?sha256=...
      Switches to a DBC from the history, which /dbc-info lists.
  GET  /dbc-github[?refresh=1]
      Whether the team DBC on GitHub matches the current one. Needs DBC_GITHUB_TOKEN.
  POST /dbc-github-update?commit=...
      Switches to the team DBC as of that GitHub commit.
"""
import base64
import http.server
import hashlib
import re
import socketserver
import os
import json
import subprocess
import logging
import tempfile
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from urllib.parse import parse_qs, quote, urlparse

logger = logging.getLogger("StatusServer")

PORT = int(os.getenv("STATUS_PORT", 8080))
TOKEN_FILE = "/app/relay_token"
DBC_ACTIVE_PATH = os.getenv("DBC_FILE_PATH", "/app/active.dbc")
DBC_UPLOAD_PATH = os.getenv("DBC_UPLOAD_PATH", DBC_ACTIVE_PATH)
# A base station's PECAN reads the DBC from the same folder, so it must stay a valid DBC.
DBC_MAX_BYTES = 4 * 1024 * 1024
# Every DBC the base station has used, newest last, so a log can be decoded with the DBC
# that was in use when it was recorded. Each version is kept once, by its SHA-256.
DBC_HISTORY_LIMIT = 100

# The team DBC on GitHub, which Settings can check for a newer version. The repo is
# private, so checking needs a read-only token. Without one, Settings says it isn't set up.
DBC_GITHUB_REPO = os.getenv("DBC_GITHUB_REPO", "Western-Formula-Racing/DBC")
DBC_GITHUB_FILE = os.getenv("DBC_GITHUB_FILE", "WFR_DBC.dbc")
DBC_GITHUB_REF = os.getenv("DBC_GITHUB_REF", "main")
DBC_GITHUB_TOKEN = os.getenv("DBC_GITHUB_TOKEN", "").strip()
GITHUB_API_URL = "https://api.github.com"
GITHUB_TIMEOUT_S = 8
GITHUB_CHECK_MAX_AGE_S = 300
GITHUB_MIN_REFRESH_S = 15

# Requests run on their own threads, so a slow GitHub check can't stall the status page.
# DBC changes still happen one at a time.
_dbc_lock = threading.RLock()
_github_lock = threading.Lock()
_github_state: dict = {"checked_at": None, "checked_mono": None, "latest": None, "error": None}
HEALTH_FILE = os.getenv("HEALTH_FILE", "/tmp/daq-health.json")
HEALTH_STALE_SECONDS = float(os.getenv("HEALTH_STALE_SECONDS", "5"))


def _unknown_health(detail: str) -> dict:
    return {
        "ts": time.time(),
        "producer_ts": None,
        "uptime_s": None,
        "healthy": False,
        "overall": "unknown",
        "components": {
            "udp_listener": {"status": "unknown", "detail": detail},
            "redis": {"status": "unknown", "detail": detail},
            "websocket_bridge": {"status": "unknown", "clients": None, "detail": detail},
            "timescale": {"status": "unknown", "state": "unknown", "rows": 0, "errors": 0, "detail": detail},
            "can_bus": {"status": "unknown", "detail": detail},
        },
        "car": {"seen_s_ago": None, "ip": os.getenv("REMOTE_IP", "unknown"), "alivable": False},
        "version": {"own": None, "car": None, "mismatch": False},
        "clock": {"synced": False, "source": "none"},
        "stats": {},
        "detail": detail,
    }


def _finalize_health(snapshot: dict) -> dict:
    now = time.time()
    result = dict(snapshot)
    result["ts"] = now

    producer_ts = result.get("producer_ts")
    stale = True
    if isinstance(producer_ts, (int, float)):
        stale = now - producer_ts > HEALTH_STALE_SECONDS

    if stale:
        components = dict(result.get("components") or {})
        udp = dict(components.get("udp_listener") or {})
        udp["status"] = "error"
        udp["detail"] = f"Health snapshot is stale or missing producer_ts (>{HEALTH_STALE_SECONDS:g}s)"
        components["udp_listener"] = udp
        result["components"] = components
        result["stale"] = True
    else:
        result["stale"] = False

    components = result.get("components") or {}
    statuses = [component.get("status", "unknown") for component in components.values()]
    healthy = bool(statuses) and all(status in ("ok", "warn") for status in statuses)
    result["healthy"] = healthy
    result["overall"] = "ok" if healthy else ("unknown" if any(status == "unknown" for status in statuses) else "error")
    return result


def _load_health_snapshot() -> dict:
    try:
        with open(HEALTH_FILE) as f:
            snapshot = json.load(f)
    except FileNotFoundError:
        return _unknown_health(f"{HEALTH_FILE} does not exist yet")
    except json.JSONDecodeError as e:
        return _unknown_health(f"{HEALTH_FILE} contains invalid JSON: {e}")
    except OSError as e:
        return _unknown_health(f"Could not read {HEALTH_FILE}: {e}")

    if not isinstance(snapshot, dict):
        return _unknown_health(f"{HEALTH_FILE} did not contain a JSON object")
    return _finalize_health(snapshot)


def _read_relay_token() -> str:
    try:
        with open(TOKEN_FILE) as f:
            return f.read().strip()
    except FileNotFoundError:
        pass
    return os.getenv("RELAY_TOKEN", "")
def _previous_dbc_path() -> str:
    return DBC_UPLOAD_PATH + ".prev"


def _dbc_meta_path(dbc_path: str) -> str:
    return dbc_path + ".json"


def _read_dbc_meta(dbc_path: str) -> dict:
    try:
        with open(_dbc_meta_path(dbc_path)) as f:
            meta = json.load(f)
    except (OSError, ValueError):
        return {}
    return meta if isinstance(meta, dict) else {}


def _describe_dbc(dbc_path: str) -> dict | None:
    try:
        with open(dbc_path, "rb") as f:
            data = f.read()
        modified = os.stat(dbc_path).st_mtime
    except FileNotFoundError:
        return None
    meta = _read_dbc_meta(dbc_path)
    return {
        # Without a recorded name, a previous file was still called active.dbc when in use.
        "name": meta.get("name") or os.path.basename(DBC_UPLOAD_PATH),
        "size": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "messages": meta.get("messages"),
        "uploaded_at": meta.get("uploaded_at"),
        "source": meta.get("source"),
        "modified_at": datetime.fromtimestamp(modified, timezone.utc).isoformat(timespec="seconds"),
    }


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ── History ──────────────────────────────────────────────────────────────────

def _history_dir() -> str:
    return os.path.join(os.path.dirname(DBC_UPLOAD_PATH) or ".", "history")


def _history_path() -> str:
    return os.path.join(_history_dir(), "history.json")


def _read_history() -> list[dict]:
    try:
        with open(_history_path()) as f:
            entries = json.load(f)
    except (OSError, ValueError):
        return []
    if not isinstance(entries, list):
        return []
    return [e for e in entries if isinstance(e, dict) and isinstance(e.get("sha256"), str)]


def _record_history(data: bytes, name: str | None, messages: int | None, source: dict | None,
                    installed_at: str) -> None:
    sha256 = hashlib.sha256(data).hexdigest()
    os.makedirs(_history_dir(), exist_ok=True)
    version_path = os.path.join(_history_dir(), f"{sha256}.dbc")
    if not os.path.exists(version_path):
        _write_atomically(version_path, data)

    entries = _read_history()
    entries.append({
        "sha256": sha256,
        "name": name,
        "messages": messages,
        "source": source,
        "installed_at": installed_at,
    })
    entries = entries[-DBC_HISTORY_LIMIT:]
    _write_atomically(_history_path(), json.dumps(entries, indent=1).encode())

    kept = {e["sha256"] for e in entries}
    for filename in os.listdir(_history_dir()):
        if filename.endswith(".dbc") and filename[:-4] not in kept:
            os.unlink(os.path.join(_history_dir(), filename))


def _sync_history() -> None:
    """Record the current DBC if it changed some other way, e.g. by setup-rpi-base.sh."""
    data = _read_optional(DBC_UPLOAD_PATH)
    if data is None:
        return
    entries = _read_history()
    if entries and entries[-1]["sha256"] == hashlib.sha256(data).hexdigest():
        return

    meta = _read_dbc_meta(DBC_UPLOAD_PATH)
    messages = meta.get("messages")
    if messages is None:
        try:
            messages = _validate_dbc(data)
        except ValueError:
            messages = None
    installed_at = meta.get("uploaded_at") or datetime.fromtimestamp(
        os.stat(DBC_UPLOAD_PATH).st_mtime, timezone.utc).isoformat(timespec="seconds")
    source = meta.get("source") or {"type": "upload" if meta.get("uploaded_at") else "pi"}
    _record_history(data, meta.get("name") or os.path.basename(DBC_UPLOAD_PATH), messages, source,
                    installed_at)


def _history_for_info() -> list[dict]:
    """Newest first, each with when it stopped being used, or None for the current one."""
    entries = _read_history()
    listed = []
    for i, entry in enumerate(entries):
        until = entries[i + 1]["installed_at"] if i + 1 < len(entries) else None
        listed.append({**entry, "until": until})
    return listed[::-1]


def _dbc_info() -> dict:
    with _dbc_lock:
        _sync_history()
        return {
            "dbc_file": os.path.basename(DBC_ACTIVE_PATH),
            "dbc_path": DBC_ACTIVE_PATH,
            "using_example": os.path.basename(DBC_ACTIVE_PATH) == "example.dbc",
            "uploaded_exists": os.path.exists(DBC_UPLOAD_PATH),
            "current": _describe_dbc(DBC_UPLOAD_PATH),
            "previous": _describe_dbc(_previous_dbc_path()),
            "history": _history_for_info(),
            "github": {
                "configured": bool(DBC_GITHUB_TOKEN),
                "repo": DBC_GITHUB_REPO,
                "file": DBC_GITHUB_FILE,
            },
            "max_bytes": DBC_MAX_BYTES,
        }


# ── GitHub ───────────────────────────────────────────────────────────────────

def _github_get(path: str):
    request = urllib.request.Request(GITHUB_API_URL + path, headers={
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Authorization": f"Bearer {DBC_GITHUB_TOKEN}",
        "User-Agent": "wfr-base-station",
    })
    with urllib.request.urlopen(request, timeout=GITHUB_TIMEOUT_S) as response:
        return json.loads(response.read())


def _github_error_text(error: Exception) -> str:
    if isinstance(error, urllib.error.HTTPError):
        if error.code in (401, 403):
            return "GitHub refused the token. It may have expired, or it can't read the DBC repo."
        if error.code == 404:
            return f"GitHub has no {DBC_GITHUB_FILE} in {DBC_GITHUB_REPO}, or the token can't see that repo."
        return f"GitHub answered with an error ({error.code})."
    if isinstance(error, (urllib.error.URLError, TimeoutError, OSError)):
        return "Couldn't reach GitHub. The base station may not be on the internet."
    return str(error)


def _git_blob_sha(data: bytes) -> str:
    """The ID git gives a file's contents, which GitHub reports for each version."""
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def _fetch_github_version(commit: str | None = None) -> dict:
    """The team DBC as of `commit`, or as of the newest commit on DBC_GITHUB_REF that changed it."""
    repo = DBC_GITHUB_REPO
    if commit is None:
        commits = _github_get(f"/repos/{repo}/commits?path={quote(DBC_GITHUB_FILE)}"
                              f"&sha={quote(DBC_GITHUB_REF)}&per_page=1")
        if not commits:
            raise ValueError(f"GitHub has no history for {DBC_GITHUB_FILE} on {DBC_GITHUB_REF}.")
        info = commits[0]
    else:
        info = _github_get(f"/repos/{repo}/commits/{commit}")
    sha = info["sha"]
    file = _github_get(f"/repos/{repo}/contents/{quote(DBC_GITHUB_FILE)}?ref={sha}")
    if file.get("encoding") != "base64" or not file.get("content"):
        raise ValueError(f"GitHub didn't send the contents of {DBC_GITHUB_FILE}.")
    data = base64.b64decode(file["content"])
    if _git_blob_sha(data) != file.get("sha"):
        raise ValueError(f"{DBC_GITHUB_FILE} from GitHub arrived damaged.")

    details = info.get("commit") or {}
    message = (details.get("message") or "").strip()
    return {
        "commit": sha,
        "date": (details.get("committer") or details.get("author") or {}).get("date"),
        "message": message.splitlines()[0][:200] if message else "",
        "url": info.get("html_url"),
        "blob_sha": file["sha"],
        "size": len(data),
        "data": data,
    }


def _github_status(refresh: bool = False) -> dict:
    status = {
        "configured": bool(DBC_GITHUB_TOKEN),
        "repo": DBC_GITHUB_REPO,
        "file": DBC_GITHUB_FILE,
        "ref": DBC_GITHUB_REF,
    }
    if not DBC_GITHUB_TOKEN:
        return status

    with _github_lock:
        checked = _github_state["checked_mono"]
        age = None if checked is None else time.monotonic() - checked
        if age is None or age > GITHUB_CHECK_MAX_AGE_S or (refresh and age > GITHUB_MIN_REFRESH_S):
            try:
                _github_state["latest"] = _fetch_github_version()
                _github_state["error"] = None
            except Exception as e:  # keep the last version seen, and say why this check failed
                logger.warning("GitHub DBC check failed: %s", e)
                _github_state["error"] = _github_error_text(e)
            _github_state["checked_at"] = _now_iso()
            _github_state["checked_mono"] = time.monotonic()
        latest = _github_state["latest"]
        status["checked_at"] = _github_state["checked_at"]
        status["error"] = _github_state["error"]

    current = _read_optional(DBC_UPLOAD_PATH)
    status["latest"] = {k: v for k, v in latest.items() if k != "data"} if latest else None
    status["current_matches"] = (
        None if latest is None or current is None else _git_blob_sha(current) == latest["blob_sha"])
    return status


def _cached_github_version(commit: str) -> dict:
    with _github_lock:
        latest = _github_state["latest"]
    if latest and latest["commit"] == commit:
        return latest
    return _fetch_github_version(commit)


def _clean_dbc_name(name: str) -> str | None:
    """Keep a filename that's safe to show, since anyone who can upload chooses it."""
    name = os.path.basename(name.replace("\\", "/"))
    name = "".join(ch for ch in name if ch.isprintable()).strip()
    return name[:120] or None


def _validate_dbc(data: bytes) -> int:
    """Return the number of messages, or raise ValueError with a reason to show the uploader."""
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        text = data.decode("cp1252", errors="replace")
    if not re.search(r"^\s*BO_\s", text, re.MULTILINE):
        raise ValueError("This file has no CAN messages (no BO_ lines), so it isn't a DBC.")
    try:
        import cantools
    except ImportError:
        return len(re.findall(r"^\s*BO_\s", text, re.MULTILINE))
    try:
        db = cantools.database.load_string(text, database_format="dbc", strict=False)
    except Exception as e:
        raise ValueError(f"This DBC couldn't be read: {e}") from e
    if not db.messages:
        raise ValueError("This DBC has no messages.")
    return len(db.messages)


def _write_atomically(path: str, data: bytes) -> None:
    """Readers never see half a file, and other containers can read it, since mkstemp makes it 0600."""
    fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(path) or ".", prefix=".upload-")
    try:
        with os.fdopen(fd, "wb") as tmp:
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
        os.chmod(tmp_path, 0o644)
        os.replace(tmp_path, path)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except FileNotFoundError:
            pass
        raise


def _read_optional(path: str) -> bytes | None:
    try:
        with open(path, "rb") as f:
            return f.read()
    except FileNotFoundError:
        return None


def _put_optional(path: str, data: bytes | None) -> None:
    if data is not None:
        _write_atomically(path, data)
    else:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


def _install_dbc(data: bytes, name: str | None, messages: int, source: dict | None = None) -> None:
    """`source` says where the file came from: an upload unless given."""
    with _dbc_lock:
        _sync_history()
        current_path, previous_path = DBC_UPLOAD_PATH, _previous_dbc_path()
        current = _read_optional(current_path)
        if current is not None:
            _write_atomically(previous_path, current)
            _put_optional(_dbc_meta_path(previous_path), _read_optional(_dbc_meta_path(current_path)))

        meta = {
            "name": name or os.path.basename(current_path),
            "messages": messages,
            "uploaded_at": _now_iso(),
            "source": source or {"type": "upload"},
        }
        _write_atomically(current_path, data)
        _write_atomically(_dbc_meta_path(current_path), json.dumps(meta).encode())
        _record_history(data, meta["name"], messages, meta["source"], meta["uploaded_at"])


def _swap_in_previous_dbc() -> bool:
    with _dbc_lock:
        _sync_history()
        current_path, previous_path = DBC_UPLOAD_PATH, _previous_dbc_path()
        previous = _read_optional(previous_path)
        if previous is None:
            return False
        previous_meta = _read_optional(_dbc_meta_path(previous_path))
        current = _read_optional(current_path)
        current_meta = _read_optional(_dbc_meta_path(current_path))

        _write_atomically(current_path, previous)
        _put_optional(_dbc_meta_path(current_path), previous_meta)
        _put_optional(previous_path, current)
        _put_optional(_dbc_meta_path(previous_path), current_meta if current is not None else None)

        # A file installed on the Pi has no metadata, but the history may know it.
        meta = _read_dbc_meta(current_path)
        sha256 = hashlib.sha256(previous).hexdigest()
        earlier = next((e for e in reversed(_read_history()) if e["sha256"] == sha256), {})
        _record_history(previous, meta.get("name") or earlier.get("name") or os.path.basename(current_path),
                        meta.get("messages") or earlier.get("messages"),
                        meta.get("source") or earlier.get("source"), _now_iso())
        return True


def _use_dbc_from_history(sha256: str) -> dict | None:
    """Switch to a version from the history, or return None if there's no such version."""
    if not re.fullmatch(r"[0-9a-f]{64}", sha256):
        return None
    with _dbc_lock:
        entry = next((e for e in reversed(_read_history()) if e["sha256"] == sha256), None)
        data = _read_optional(os.path.join(_history_dir(), f"{sha256}.dbc"))
        if entry is None or data is None:
            return None
        _install_dbc(data, entry.get("name"), _validate_dbc(data), entry.get("source"))
        return entry


DIRECTORY = os.path.dirname(os.path.dirname(os.path.abspath(__file__))) + "/status"
# SET_TIME_ENABLED must be explicitly set to "true" to allow the /set-time endpoint.
# This prevents unauthenticated callers from modifying the host clock.
SET_TIME_ENABLED = os.getenv("SET_TIME_ENABLED", "false").lower() == "true"


class StatusTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


class StatusHTTPRequestHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIRECTORY, **kwargs)

    def end_headers(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        super().end_headers()

    def log_message(self, format, *args):
        logger.info("%s - - [%s] %s" % (self.address_string(), self.log_date_time_string(), format % args))

    def do_GET(self):
        path = urlparse(self.path).path
        if path == '/health':
            self._json_response(200, _load_health_snapshot())
            return
        if path == '/relay-info':
            token = _read_relay_token()
            port = int(os.getenv("RELAY_LISTEN_PORT", "9089"))
            self._json_response(200, {"token": token, "port": port, "enabled": True})
            return
        if path == '/dbc-info':
            self._json_response(200, _dbc_info())
            return
        if path == '/dbc-github':
            refresh = parse_qs(urlparse(self.path).query).get("refresh", [""])[0] == "1"
            self._json_response(200, _github_status(refresh))
            return
        super().do_GET()

    def do_OPTIONS(self):
        self.send_response(200)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.end_headers()

    def do_POST(self):
        path = urlparse(self.path).path
        if path == '/relay-token':
            self._handle_relay_token()
            return
        if path == '/dbc-upload':
            self._handle_dbc_upload()
            return
        if path == '/dbc-restore':
            self._handle_dbc_restore()
            return
        if path == '/dbc-use':
            self._handle_dbc_use()
            return
        if path == '/dbc-github-update':
            self._handle_dbc_github_update()
            return
        if path == '/set-time':
            if not SET_TIME_ENABLED:
                self._json_response(403, {"error": "set-time is disabled (set SET_TIME_ENABLED=true)"})
                return
            self._handle_set_time()
        else:
            self.send_response(404)
            self.end_headers()

    def _handle_set_time(self):
        try:
            length = int(self.headers.get('Content-Length', 0))
            body = json.loads(self.rfile.read(length))
            time_str = body.get('time', '').strip()
            if not time_str:
                self._json_response(400, {"error": "Missing 'time' field"})
                return

            # `date -s` accepts ISO 8601 and many other formats.
            # The container must run with privileged: true for this to affect the host clock.
            result = subprocess.run(
                ["date", "-s", time_str],
                capture_output=True, text=True, timeout=5
            )
            if result.returncode != 0:
                logger.error(f"date -s failed: {result.stderr}")
                self._json_response(500, {"error": result.stderr.strip()})
                return

            new_time = result.stdout.strip()
            logger.info(f"System clock set to: {new_time}")
            self._json_response(200, {"ok": True, "time": new_time})

        except Exception as e:
            logger.error(f"/set-time error: {e}")
            self._json_response(500, {"error": str(e)})

    def _handle_relay_token(self):
        try:
            length = int(self.headers.get('Content-Length', 0))
            body = json.loads(self.rfile.read(length))
            token = body.get('token', '').strip()
            with open(TOKEN_FILE, 'w') as f:
                f.write(token)
            logger.info("Relay token updated via UI")
            self._json_response(200, {"ok": True, "token": token})
        except Exception as e:
            logger.error(f"/relay-token error: {e}")
            self._json_response(500, {"error": str(e)})

    def _handle_dbc_upload(self):
        try:
            length = int(self.headers.get('Content-Length', 0) or 0)
            if length <= 0:
                self._json_response(400, {"error": "Missing DBC file body"})
                return
            if length > DBC_MAX_BYTES:
                self._json_response(413, {"error": f"A DBC can be at most {DBC_MAX_BYTES // (1024 * 1024)} MB"})
                return

            data = self.rfile.read(length)
            if len(data) < length:
                self._json_response(400, {"error": "The upload was cut off"})
                return
            try:
                messages = _validate_dbc(data)
            except ValueError as e:
                self._json_response(400, {"error": str(e)})
                return

            query = parse_qs(urlparse(self.path).query)
            name = _clean_dbc_name(query.get("name", [""])[0])
            _install_dbc(data, name, messages)
            logger.info("DBC uploaded: %s (%s, %d messages)", DBC_UPLOAD_PATH, name, messages)
            self._json_response(200, {
                "ok": True,
                "path": DBC_UPLOAD_PATH,
                "message": "Saved. PECAN pages load it when they reload. Restart telemetry for it to decode with it.",
                "dbc": _dbc_info(),
            })
        except Exception as e:
            logger.error(f"/dbc-upload error: {e}")
            self._json_response(500, {"error": str(e)})

    def _handle_dbc_restore(self):
        try:
            if not _swap_in_previous_dbc():
                self._json_response(404, {"error": "There's no previous DBC to switch back to"})
                return
            logger.info("DBC switched back to the previous file: %s", DBC_UPLOAD_PATH)
            self._json_response(200, {"ok": True, "dbc": _dbc_info()})
        except Exception as e:
            logger.error(f"/dbc-restore error: {e}")
            self._json_response(500, {"error": str(e)})

    def _handle_dbc_use(self):
        try:
            sha256 = parse_qs(urlparse(self.path).query).get("sha256", [""])[0]
            try:
                entry = _use_dbc_from_history(sha256)
            except ValueError as e:
                self._json_response(400, {"error": str(e)})
                return
            if entry is None:
                self._json_response(404, {"error": "That DBC isn't in the history"})
                return
            logger.info("DBC switched to %s (%s) from the history", entry.get("name"), sha256[:12])
            self._json_response(200, {"ok": True, "dbc": _dbc_info()})
        except Exception as e:
            logger.error(f"/dbc-use error: {e}")
            self._json_response(500, {"error": str(e)})

    def _handle_dbc_github_update(self):
        try:
            if not DBC_GITHUB_TOKEN:
                self._json_response(400, {"error": "Checking GitHub isn't set up on this base station"})
                return
            commit = parse_qs(urlparse(self.path).query).get("commit", [""])[0]
            if not re.fullmatch(r"[0-9a-f]{40}", commit):
                self._json_response(400, {"error": "Missing the GitHub commit to update to"})
                return
            try:
                version = _cached_github_version(commit)
            except Exception as e:
                self._json_response(502, {"error": _github_error_text(e)})
                return
            try:
                messages = _validate_dbc(version["data"])
            except ValueError as e:
                self._json_response(400, {"error": f"The DBC on GitHub isn't usable: {e}"})
                return

            source = {
                "type": "github",
                "repo": DBC_GITHUB_REPO,
                "commit": version["commit"],
                "date": version["date"],
                "message": version["message"],
                "url": version["url"],
            }
            _install_dbc(version["data"], DBC_GITHUB_FILE, messages, source)
            logger.info("DBC updated from GitHub: %s @ %s", DBC_GITHUB_FILE, version["commit"][:7])
            self._json_response(200, {"ok": True, "dbc": _dbc_info()})
        except Exception as e:
            logger.error(f"/dbc-github-update error: {e}")
            self._json_response(500, {"error": str(e)})

    def _json_response(self, code: int, payload: dict):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def run_status_server():
    """Main entry point for status HTTP server."""
    os.chdir(DIRECTORY)
    with StatusTCPServer(("0.0.0.0", PORT), StatusHTTPRequestHandler) as httpd:
        logger.info(f"Serving status page at http://0.0.0.0:{PORT}")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            logger.info("Shutting down status server...")


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(name)s - %(levelname)s - %(message)s')
    run_status_server()
