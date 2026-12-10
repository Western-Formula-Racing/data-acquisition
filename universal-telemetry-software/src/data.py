import asyncio
import contextlib
import socket
import struct
import time
import os
import json
import logging
import can
import redis.asyncio as aioredis
from collections import deque
import csv
import tempfile

from src.config import (
    REMOTE_IP, UDP_PORT, TCP_PORT,
    REDIS_URL, REDIS_CAN_CHANNEL, REDIS_UPLINK_CHANNEL, ENABLE_UPLINK,
    REDIS_WS_CLIENTS_KEY, REDIS_HEARTBEAT_CHANNEL,
)
from src import redis_utils, utils
from src.heartbeat import pump_pubsub_with_heartbeat, run_heartbeat_writer
from src.pi_stats import (PI_STATS_ID, PI_STATS_INTERVAL_S, PI_STATS_LOG_EVERY, PiStatsLog,
                          is_pseudo_frame, pack_pi_stats, read_cpu_temp_c, unpack_pi_stats)
from src.version import get_git_hash

BATCH_SIZE = 20
BATCH_TIMEOUT = 0.05  # 50ms
BUFFER_DURATION = 60  # 1 minute ring buffer
MISSING_CHECK_INTERVAL = 10.0
UPLINK_MAGIC = b'\xCA\xFE'
HEALTH_FILE = os.getenv("HEALTH_FILE", "/tmp/daq-health.json")

logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(levelname)s - %(message)s')
logger = logging.getLogger(__name__)

class CANMessage:
    def __init__(self, timestamp, can_id, data):
        self.timestamp = timestamp
        self.can_id = can_id
        self.data = data

    def pack(self):
        # timestamp (double), can_id (uint32), data (8 bytes)
        return struct.pack("!dI8s", self.timestamp, self.can_id, self.data)

    @classmethod
    def unpack(cls, binary_data):
        timestamp, can_id, data = struct.unpack("!dI8s", binary_data)
        return cls(timestamp, can_id, data)

ECU_TIMESTAMP_ID = 1999  # VCU_Timestamp — ECU broadcasts RTC epoch ms at 1 Hz

# If RPi system clock is already past this date, trust it without waiting for ECU sync.
# This covers RPis that have NTP or were manually set via the status page (/set-time).
# Update each season if clocks are known to be unreliable.
# NOTE: 2026-03-22 is today's date at time of writing.
_SYSTEM_CLOCK_TRUST_EPOCH = 1742601600.0  # 2026-03-22 00:00:00 UTC

# Only a base with no laptop and no internet needs this: laptop clocks are trusted.
_CAR_TIME_PUSH_REQUIRES_SYNC = os.getenv("CAR_TIME_PUSH_REQUIRES_SYNC", "false").lower() == "true"


def base_clock_may_set_car(requires_sync: bool) -> bool:
    """A stale base clock must not overwrite a good clock on the car."""
    return not requires_sync or utils.clock_is_ntp_synced() is True


class TelemetryNode:
    def __init__(self, can_event=None, telemetry_event=None):
        self.buffer = deque()
        self.seq_num = 0
        self.received_messages = {} # seq_num -> message_batch
        self.role = os.getenv("ROLE", "auto")
        self.has_can = False
        self.can_event = can_event  # multiprocessing.Event signalled on each CAN RX
        self.telemetry_event = telemetry_event  # heartbeat for LED status
        self.direct_queue: asyncio.Queue | None = None  # set by main.py for car mode (no Redis)
        self.redis_client = None if self.role == "car" else redis_utils.get_sync_client(REDIS_URL)
        # ECU clock sync — offset between ECU RTC and local monotonic clock
        self._clock_offset: float | None = None   # epoch_sec - monotonic at last sync
        self._last_ecu_sync: float = 0.0          # monotonic time of last valid ECU 1999
        self._sync_source: str = "none"           # "ecu_rtc" | "system_clock" | "override"
        self._base_to_car_offset: float | None = None # Offset between base station time and car's 1970 time
        self._last_raw_car_time: float | None = None  # Raw timestamp of last message
        self._car_internal_jump: float | None = None  # Cumulative jump from 1970 to 2026+ internal car time
        self._car_time_synced: bool = False           # True after successful time injection to car Pi
        self._base_clock_bad: bool = False            # True if base clock is before 2026-04-01 (unsafe to inject)
        self.status_map = {}                          # seq -> status (0: missing, 1: udp, 2: tcp)
        self._second_status: dict[int, int] = {}      # wall-clock second -> aggregate status (0=miss, 1=ok, 2=recovered)
        self.latest_seq = -1
        self.last_udp_time = 0.0
        self._start_time = time.time()
        self._udp_listener_bound = False
        self._own_git_hash: str = get_git_hash()
        self._car_git_hash: str | None = None         # None until first successful version check
        self._car_pi: dict | None = None              # Latest car Pi readings, with "received_at"

    def _handle_pseudo_frame(self, can_id: int, data: bytes) -> None:
        """Readings the car sends in its stream that aren't CAN frames."""
        if can_id == PI_STATS_ID:
            readings = unpack_pi_stats(data)
            if readings is not None:
                self._car_pi = {**readings, "received_at": time.time()}

    def _car_pi_snapshot(self, max_age_s: float = 10.0) -> dict | None:
        """The car Pi's readings for system_stats, or None once they are stale."""
        if self._car_pi is None or time.time() - self._car_pi["received_at"] > max_age_s:
            return None
        return {k: v for k, v in self._car_pi.items() if k != "received_at"}

    def publish(self, channel, data):
        redis_utils.safe_publish(self.redis_client, channel, data, logger)
        if self.direct_queue is not None:
            try:
                self.direct_queue.put_nowait(data)
            except asyncio.QueueFull:
                pass  # drop under backpressure rather than block the CAN reader

    def _handle_ecu_timestamp(self, data: bytes) -> None:
        """Extract epoch_ms from ECU VCU_Timestamp message and update clock offset."""
        if len(data) < 8:
            return
        epoch_ms = struct.unpack_from("<q", data)[0]  # int64 little-endian
        if epoch_ms <= 0:
            return
        mono = time.monotonic()
        self._clock_offset = epoch_ms / 1000.0 - mono
        self._last_ecu_sync = mono
        self._sync_source = "ecu_rtc"
        logger.info(f"ECU time sync: epoch={epoch_ms/1000:.3f}  offset={self._clock_offset:+.3f}s")

    def _try_auto_sync(self) -> None:
        """Check fallback time sources when no ECU sync has arrived yet.

        Priority:
          1. ECU RTC (handled by _handle_ecu_timestamp, always wins)
          2. RPi system clock past _SYSTEM_CLOCK_TRUST_EPOCH — covers NTP-synced RPis
             and RPis whose clock was manually set via POST /set-time on the status page.
        """
        if self._clock_offset is not None:
            return  # already synced

        sys_time = time.time()

        if sys_time > _SYSTEM_CLOCK_TRUST_EPOCH:
            self._clock_offset = sys_time - time.monotonic()
            self._sync_source = "system_clock"
            logger.info(
                f"System clock past 2026-03-22 ({sys_time:.0f}), trusting RPi clock. "
                "Update _SYSTEM_CLOCK_TRUST_EPOCH if RPi clock is known bad."
            )

    def _corrected_time(self) -> float:
        """Return current time using the best available clock source."""
        if self._clock_offset is not None:
            return time.monotonic() + self._clock_offset
        return time.time()

    @property
    def _ecu_synced(self) -> bool:
        return self._clock_offset is not None

    def _redis_ok(self) -> bool:
        if not self.redis_client:
            return False
        try:
            return bool(self.redis_client.ping())
        except Exception as e:
            logger.warning(f"Redis health check failed: {e}")
            return False

    def _websocket_client_counts(self) -> dict[str, int] | None:
        if not self.redis_client:
            return None
        try:
            raw = self.redis_client.get(REDIS_WS_CLIENTS_KEY)
        except Exception as e:
            logger.debug(f"WebSocket client count unavailable: {e}")
            return None
        if raw is None:
            return None
        try:
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8")
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                total = int(parsed.get("total", 0))
                internal = int(parsed.get("internal", 0))
                external = int(parsed.get("external", max(0, total - internal)))
                return {
                    "total": total,
                    "internal": internal,
                    "external": external,
                }
        except (TypeError, ValueError, json.JSONDecodeError):
            pass
        try:
            total = int(raw)
            return {"total": total, "internal": 0, "external": total}
        except (TypeError, ValueError):
            logger.debug(f"Invalid WebSocket client count in Redis: {raw!r}")
            return None

    def _build_health_snapshot(self, stats_payload: dict, redis_ok: bool, timescale_status: dict | None) -> dict:
        now = time.time()
        seen_s_ago = now - self.last_udp_time if self.last_udp_time else None
        car_alive = bool(seen_s_ago is not None and seen_s_ago < 5)

        timescale_mode = os.getenv("ENABLE_TIMESCALE_LOGGING", "false").lower()
        timescale_enabled = os.getenv("TIMESCALE_EFFECTIVE_ENABLED", "true" if timescale_mode == "true" else "false").lower() == "true"

        if timescale_enabled:
            if not timescale_status:
                timescale_component = {
                    "status": "unknown",
                    "state": "not_reported",
                    "rows": 0,
                    "errors": 0,
                    "detail": "No timescale:status value in Redis",
                }
            elif timescale_status.get("ok"):
                age = now - float(timescale_status.get("ts") or 0)
                timescale_component = {
                    "status": "warn" if age > 30 else "ok",
                    "state": "stale" if age > 30 else "writing",
                    "rows": timescale_status.get("rows", 0),
                    "errors": timescale_status.get("errors", 0),
                    "detail": "Timescale status is stale" if age > 30 else None,
                }
            else:
                timescale_component = {
                    "status": "error",
                    "state": "error",
                    "rows": timescale_status.get("rows", 0),
                    "errors": timescale_status.get("errors", 0),
                    "detail": timescale_status.get("error") or "Timescale bridge reported an error",
                }
        else:
            detail = (
                "ENABLE_TIMESCALE_LOGGING=auto and TimescaleDB is not reachable"
                if timescale_mode == "auto"
                else "ENABLE_TIMESCALE_LOGGING=false"
            )
            timescale_component = {
                "status": "warn",
                "state": "disabled",
                "rows": 0,
                "errors": 0,
                "detail": detail,
            }

        version_mismatch = (
            self._own_git_hash is not None
            and self._car_git_hash is not None
            and self._own_git_hash != self._car_git_hash
        )
        can_bus_detail = None
        if not car_alive:
            can_bus_detail = (
                "No CAN frames received from car"
                if seen_s_ago is None
                else f"No CAN frames received for {seen_s_ago:.1f}s"
            )
        websocket_clients = self._websocket_client_counts()

        return {
            "producer_ts": now,
            "uptime_s": int(now - self._start_time),
            "components": {
                "udp_listener": {
                    "status": "ok" if self._udp_listener_bound else "error",
                    "detail": None if self._udp_listener_bound else f"UDP listener is not bound on port {UDP_PORT}",
                },
                "redis": {
                    "status": "ok" if redis_ok else "error",
                    "detail": None if redis_ok else "Redis PING failed",
                },
                "websocket_bridge": {
                    "status": "ok",
                    "clients": websocket_clients["total"] if websocket_clients else None,
                    "internal_clients": websocket_clients["internal"] if websocket_clients else None,
                    "external_clients": websocket_clients["external"] if websocket_clients else None,
                    "detail": None if websocket_clients is not None else "Client count unavailable",
                },
                "timescale": timescale_component,
                "can_bus": {
                    "status": "ok" if car_alive else "error",
                    "detail": can_bus_detail,
                },
            },
            "car": {
                "seen_s_ago": round(seen_s_ago, 3) if seen_s_ago is not None else None,
                "ip": os.getenv("REMOTE_IP", "unknown"),
                "alivable": car_alive,
            },
            "version": {
                "own": self._own_git_hash,
                "car": self._car_git_hash,
                "mismatch": bool(version_mismatch),
            },
            "clock": {
                "synced": self._ecu_synced,
                "source": self._sync_source,
                "car_time_synced": self._car_time_synced,
                "base_clock_bad": self._base_clock_bad,
            },
            "stats": stats_payload,
        }

    def _write_health_snapshot(self, snapshot: dict) -> None:
        directory = os.path.dirname(HEALTH_FILE) or "."
        try:
            os.makedirs(directory, exist_ok=True)
            with tempfile.NamedTemporaryFile("w", delete=False, dir=directory, prefix=".daq-health-", suffix=".tmp") as tmp:
                json.dump(snapshot, tmp, separators=(",", ":"))
                tmp.flush()
                os.fsync(tmp.fileno())
                tmp_path = tmp.name
            os.replace(tmp_path, HEALTH_FILE)
        except Exception as e:
            logger.warning(f"Failed to write health snapshot {HEALTH_FILE}: {e}")
            try:
                if "tmp_path" in locals() and os.path.exists(tmp_path):
                    os.unlink(tmp_path)
            except OSError:
                pass

    def detect_role(self):
        if self.role != "auto":
            logger.info(f"Role explicitly set to: {self.role}")
            return self.role
        
        try:
            # Try to see if can0 exists
            with can.interface.Bus(channel='can0', bustype='socketcan') as bus:
                logger.info("Detected CAN bus (can0). Setting role to CAR.")
                self.has_can = True
                return "car"
        except Exception:
            logger.info("No CAN bus detected. Setting role to BASE.")
            return "base"

    async def run_car(self):
        logger.info("Starting Car Mode...")
        queue = asyncio.Queue()

        # CAN Reader Task
        async def can_reader():
            use_simulation = os.getenv("SIMULATE", "false").lower() == "true"
            bus = None

            if not use_simulation:
                try:
                    bus = can.interface.Bus(channel='can0', bustype='socketcan')
                    logger.info("CAN Reader started on can0")
                except Exception as e:
                    logger.critical(f"FATAL: CAN Bus initialization failed ({e}). "
                                    f"Ensure 'can0' is UP or set SIMULATE=true.")
                    raise RuntimeError(f"CAN Bus initialization failed: {e}") from e

            if use_simulation:
                logger.warning("="*60)
                logger.warning("  ███  SIMULATION MODE ACTIVE  ███")
                logger.warning("  Generating fake CAN frames — NOT reading real hardware!")
                logger.warning("="*60)
                import random

                # Standard IDs from example.dbc: 192 (VCU), 256 (MC), 512 (BMS), 768 (Wheels)
                # Extended IDs from example.dbc (actual 29-bit arbitration IDs, no EFF bit):
                #   403105268 = 0x1806E5F4  Charger_Command  (DBC ID 2550588916)
                #   419385573 = 0x18FF50E5  Charger_Status   (DBC ID 2566869221)
                sim_ids = [192, 256, 512, 768, 403105268, 419385573]

                while True:
                    await asyncio.sleep(0.01)  # ~100 Hz
                    can_id = random.choice(sim_ids)
                    data = bytes([random.randint(0, 255) for _ in range(8)])
                    if self.can_event is not None:
                        self.can_event.set()
                    telemetry_msg = CANMessage(self._corrected_time(), can_id, data)
                    await queue.put(telemetry_msg)
                return  # unreachable, but makes intent clear

            # ── Real CAN read loop ────────────────────────────────────────
            loop = asyncio.get_running_loop()
            consecutive_errors = 0
            MAX_CONSECUTIVE_ERRORS = 50  # give up after sustained failures

            while True:
                try:
                    msg = await loop.run_in_executor(None, lambda: bus.recv(0.1))
                    consecutive_errors = 0  # reset on any successful call
                    if msg:
                        # Skip error/remote frames (generated when can0 is up but bus disconnected)
                        if msg.is_error_frame or msg.is_remote_frame:
                            logger.debug(f"Filtered CAN noise/error frame: ID={msg.arbitration_id}")
                            continue
                        if self.can_event is not None:
                            self.can_event.set()
                        if msg.arbitration_id == ECU_TIMESTAMP_ID:
                            self._handle_ecu_timestamp(bytes(msg.data))
                        if not self._ecu_synced:
                            self._try_auto_sync()
                        telemetry_msg = CANMessage(self._corrected_time(), msg.arbitration_id, msg.data)
                        await queue.put(telemetry_msg)
                except Exception as e:
                    consecutive_errors += 1
                    logger.error(f"CAN recv() error #{consecutive_errors}: {e}")
                    if consecutive_errors >= MAX_CONSECUTIVE_ERRORS:
                        logger.error(
                            f"CAN recv() failed {MAX_CONSECUTIVE_ERRORS} times in a row. "
                            "CAN interface is likely dead. Stopping CAN reader "
                            "(restart container to retry). NOT entering simulation."
                        )
                        return
                    await asyncio.sleep(1.0)  # backoff before retry

        # UDP Sender Task
        async def udp_sender():
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                # Set Type of Service (ToS) to IPTOS_LOWDELAY (0x10) for high priority
                sock.setsockopt(socket.IPPROTO_IP, socket.IP_TOS, 0x10)
            except Exception:
                pass # Might not be supported on all platforms/containers

            batch = []
            last_send = time.time()
            
            while True:
                try:
                    msg = await asyncio.wait_for(queue.get(), timeout=BATCH_TIMEOUT)
                    batch.append(msg)
                except asyncio.TimeoutError:
                    pass

                if batch and (len(batch) >= BATCH_SIZE or (time.time() - last_send) >= BATCH_TIMEOUT):
                    self.seq_num += 1
                    # Pack: Seq (uint64), Count (uint16), then messages
                    payload = struct.pack("!QH", self.seq_num, len(batch))
                    for m in batch:
                        payload += m.pack()
                    
                    try:
                        sock.sendto(payload, (REMOTE_IP, UDP_PORT))
                    except (PermissionError, OSError) as e:
                        # This can happen if iptables is blocking the packet
                        logger.debug(f"UDP send failed: {e}")

                    # Publish locally to Redis so the WebSocket bridge
                    # can serve data to PECAN without a base station.
                    msgs_to_publish = [{
                        "time": int(m.timestamp * 1000),
                        "canId": m.can_id,
                        "data": list(m.data)
                    } for m in batch if not is_pseudo_frame(m.can_id)]
                    if msgs_to_publish:
                        self.publish(REDIS_CAN_CHANNEL, json.dumps(msgs_to_publish))

                    # Store in ring buffer (1 min)
                    self.buffer.append((self.seq_num, batch, time.time()))
                    while self.buffer and time.time() - self.buffer[0][2] > BUFFER_DURATION:
                        self.buffer.popleft()

                    batch = []
                    last_send = time.time()

        # Heartbeat Injector Task — fallback when no ECU on bus (e.g. bench testing)
        async def inject_heartbeat():
            while True:
                try:
                    # Only inject if no ECU time sync received in the last 3s
                    if time.monotonic() - self._last_ecu_sync > 3.0:
                        epoch_ms = int(time.time() * 1000)
                        timestamp_bytes = struct.pack("<q", epoch_ms)  # int64 LE, matches ECU format
                        self._handle_ecu_timestamp(timestamp_bytes)   # also updates clock offset
                        self._sync_source = "system_clock"            # override: not a real ECU sync
                        hb_msg = CANMessage(self._corrected_time(), ECU_TIMESTAMP_ID, timestamp_bytes)
                        await queue.put(hb_msg)
                except Exception as e:
                    logger.debug(f"Failed to inject heartbeat: {e}")

                await asyncio.sleep(1.0)

        # Car Pi temperature: in the stream to the base every second, and in a local CSV,
        # since the CAN recorder only records the bus.
        async def pi_stats_sender():
            log = PiStatsLog()
            count = 0
            while True:
                try:
                    temp = read_cpu_temp_c()
                    await queue.put(CANMessage(self._corrected_time(), PI_STATS_ID, pack_pi_stats(temp)))
                    if count % PI_STATS_LOG_EVERY == 0:
                        log.write(temp)
                    count += 1
                except Exception as e:
                    logger.debug(f"Car Pi stats failed: {e}")
                await asyncio.sleep(PI_STATS_INTERVAL_S)

        # TCP Resend Server
        async def handle_resend(reader, writer):
            data = await reader.read(1024)
            try:
                request = json.loads(data.decode())
                missing_seqs = request.get("missing", [])
                logger.info(f"Resend request for {len(missing_seqs)} batches")
                
                # Find missing batches in buffer
                response = []
                buffer_lookup = {item[0]: item[1] for item in self.buffer}
                
                for seq in missing_seqs:
                    if seq in buffer_lookup:
                        # Simple format for resend: [seq, [msgs...]]
                        msgs = [{"t": m.timestamp, "id": m.can_id, "d": m.data.hex()} for m in buffer_lookup[seq]]
                        response.append({"seq": seq, "msgs": msgs})
                
                writer.write(json.dumps(response).encode() + b"\n")
                await writer.drain()
            except Exception as e:
                logger.error(f"Resend error: {e}")
            finally:
                writer.close()
                await writer.wait_closed()

        # Uplink Receiver Task — listen for 0xCAFE uplink packets and write to CAN bus
        async def uplink_receiver():
            if not ENABLE_UPLINK:
                logger.info("Car uplink receiver DISABLED (set ENABLE_UPLINK=true to enable)")
                return

            logger.info("Car uplink receiver ENABLED — listening for 0xCAFE packets")
            uplink_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            uplink_sock.bind(('0.0.0.0', UDP_PORT))
            uplink_sock.setblocking(False)
            loop = asyncio.get_running_loop()

            # Try to open CAN bus for writing
            can_bus = None
            if os.getenv("SIMULATE", "false").lower() != "true":
                try:
                    can_bus = can.interface.Bus(channel='can0', bustype='socketcan')
                    logger.info("Uplink CAN bus opened for writing on can0")
                except Exception as e:
                    logger.warning(f"Uplink: could not open CAN bus for writing ({e}). Messages will be logged only.")

            while True:
                try:
                    data = await loop.sock_recv(uplink_sock, 4096)
                except Exception as e:
                    logger.error(f"Uplink receive error: {e}")
                    await asyncio.sleep(0.1)
                    continue

                # Check for 0xCAFE magic header
                if len(data) < 12 or data[:2] != UPLINK_MAGIC:
                    continue

                seq, count = struct.unpack("!QH", data[2:12])
                offset = 12
                for _ in range(count):
                    if offset + 20 > len(data):
                        break
                    msg = CANMessage.unpack(data[offset:offset + 20])
                    offset += 20

                    # Write to CAN bus
                    if can_bus:
                        try:
                            can_msg = can.Message(
                                arbitration_id=msg.can_id,
                                data=msg.data,
                                is_extended_id=msg.can_id > 0x7FF,
                            )
                            can_bus.send(can_msg)
                            logger.info(f"Uplink CAN write: canId={msg.can_id} seq={seq}")
                        except Exception as e:
                            logger.error(f"Uplink CAN send failed: {e}")
                    else:
                        logger.info(f"Uplink received (sim): canId={msg.can_id} data={list(msg.data)} seq={seq}")

        resend_server = await asyncio.start_server(handle_resend, '0.0.0.0', TCP_PORT)

        # Throughput listener for link diagnostics burst test
        from src.throughput_listener import throughput_listener_task

        tasks = [
            can_reader(),
            udp_sender(),
            resend_server.serve_forever(),
            throughput_listener_task(),
            utils.heartbeat_coro(self.telemetry_event),
            inject_heartbeat(),
            pi_stats_sender(),
        ]
        if ENABLE_UPLINK:
            tasks.append(uplink_receiver())
        await asyncio.gather(*tasks)

    async def run_base(self):
        logger.info("Starting Base Station Mode...")
        expected_seq = None
        missing_seqs = set()
        missing_seq_seconds = {}
        stats = {"received": 0, "missing": 0, "recovered": 0, "messages": 0}
        
        raw_logs_dir = "/app/raw_can_logs"
        os.makedirs(raw_logs_dir, exist_ok=True)
        session_id = os.environ.get("BOOT_SESSION_ID", "default")
        csv_path = os.path.join(raw_logs_dir, f"raw_can_{session_id}.csv")
        raw_msg_queue = asyncio.Queue()
        _csv_is_new = not os.path.exists(csv_path)

        async def raw_csv_logger():
            # Append mode — each flush is durable, no footer required.
            # Safe on sudden power loss; only the current 1s batch is at risk.
            try:
                with open(csv_path, "a", newline="") as f:
                    writer = csv.writer(f)
                    if _csv_is_new:
                        writer.writerow(["time_ms", "can_id", "data_hex"])
                        f.flush()
                    while True:
                        await asyncio.sleep(1.0)
                        if raw_msg_queue.empty():
                            continue
                        batch = []
                        while not raw_msg_queue.empty() and len(batch) < 10000:
                            batch.append(raw_msg_queue.get_nowait())
                        for m in batch:
                            writer.writerow([m["time_ms"], m["can_id"], m["data"].hex()])
                        f.flush()
            except Exception as e:
                logger.error(f"Base CSV logger error: {e}")

        
        # UDP Receiver Task
        async def udp_receiver():
            nonlocal expected_seq
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.bind(('0.0.0.0', UDP_PORT))
            self._udp_listener_bound = True
            sock.setblocking(False)
            loop = asyncio.get_running_loop()
            
            logger.info(f"Listening for UDP on {UDP_PORT}")
            while True:
                try:
                    data = await loop.sock_recv(sock, 4096)
                except Exception as e:
                    logger.error(f"Receive error: {e}")
                    await asyncio.sleep(0.1)
                    continue

                if len(data) < 10: continue
                
                seq, count = struct.unpack("!QH", data[:10])
                now_sec = int(time.time())

                if expected_seq is None:
                    expected_seq = seq
                    logger.info(f"Initial sequence: {seq}")

                # Sequence reset detection (e.g. car restarted)
                if expected_seq is not None and seq < expected_seq - 1000:
                    logger.info(f"Sequence reset detected. Expected {expected_seq}, got {seq}. Resetting expected_seq.")
                    expected_seq = seq
                    missing_seqs.clear()
                    missing_seq_seconds.clear()
                
                if seq > expected_seq:
                    # Gap detected
                    gap = seq - expected_seq
                    stats["missing"] += gap
                    for s in range(expected_seq, seq):
                        missing_seqs.add(s)
                        missing_seq_seconds[s] = now_sec
                        # Keep missing list manageable
                        if len(missing_seqs) > 1000:
                            oldest = min(missing_seqs)
                            missing_seqs.remove(oldest)
                            missing_seq_seconds.pop(oldest, None)
                elif seq < expected_seq:
                    # Out of order or duplicate
                    if seq in missing_seqs:
                        missing_seqs.remove(seq)
                        recovered_sec = missing_seq_seconds.pop(seq, now_sec)
                        stats["recovered"] += 1
                        # recovered packets were already counted as "missing" when the gap was found
                        # do NOT count them as "received" or "messages" here
                    else:
                        # Duplicate packet: ignore
                        continue
                        
                if seq >= expected_seq:
                    stats["received"] += 1
                    stats["messages"] += count
                
                expected_seq = max(expected_seq, seq + 1)
                
                # Update status map for visualization
                self.last_udp_time = time.time()
                if seq > self.latest_seq:
                    if self.latest_seq != -1:
                        for s in range(self.latest_seq + 1, seq):
                            self.status_map[s] = 0
                    self.status_map[seq] = 1
                    self.latest_seq = seq
                    # Prune status map to last 3000 sequences
                    if len(self.status_map) > 3000:
                        min_seq = self.latest_seq - 2999
                        self.status_map = {s: v for s, v in self.status_map.items() if s >= min_seq}
                    self._second_status[now_sec] = 1
                elif seq in self.status_map and self.status_map[seq] == 0:
                    self.status_map[seq] = 1 # Out-of-order UDP arrival
                    self._second_status[recovered_sec] = 2
                
                # Process messages
                offset = 10
                msgs_to_publish = []
                for _ in range(count):
                    if offset + 20 > len(data): break
                    msg = CANMessage.unpack(data[offset:offset+20])
                    if is_pseudo_frame(msg.can_id):
                        # Not CAN: kept out of the CAN feed and the raw CSV.
                        self._handle_pseudo_frame(msg.can_id, bytes(msg.data))
                        offset += 20
                        continue
                    if msg.can_id == ECU_TIMESTAMP_ID:
                        self._handle_ecu_timestamp(bytes(msg.data))
                        
                    msg_time = msg.timestamp
                    base_pi_time = time.time()
                    
                    # 1. Detect Car ECU Time Jump
                    if self._last_raw_car_time is not None:
                        jump = msg_time - self._last_raw_car_time
                        if jump > 315360000: # Jumped > 10 years (1970 to 2026)
                            self._car_internal_jump = jump
                            logger.info(f"Car jump detected! size: {jump}s")
                            # Calculate the true correction between true time and what the continuous timeline says
                            current_offset = self._base_to_car_offset or 0.0
                            correction = msg_time - (self._last_raw_car_time + current_offset)
                            
                            session_id = os.environ.get("BOOT_SESSION_ID", "default")
                            sync_states_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "sync_states")
                            os.makedirs(sync_states_dir, exist_ok=True)
                            
                            sidecar_path = os.path.join(sync_states_dir, f"correction_{session_id}.json")
                            with open(sidecar_path, "w") as f:
                                json.dump({
                                    "boot_session_id": session_id,
                                    "correction_seconds": correction,
                                    "created_at": base_pi_time,
                                    "base_timeline_start": (self._last_raw_car_time + current_offset)
                                }, f)
                                
                    self._last_raw_car_time = msg_time

                    # 2. Reverse the Car's internal jump so the Base Timeline stays perfectly continuous locally
                    effective_msg_time = msg_time
                    if self._car_internal_jump is not None:
                        effective_msg_time -= self._car_internal_jump

                    # 3. Apply Base Pi overrides (if the car started in 1970)
                    if effective_msg_time < 1742601600 and base_pi_time > _SYSTEM_CLOCK_TRUST_EPOCH:
                        if self._base_to_car_offset is None:
                            self._base_to_car_offset = base_pi_time - effective_msg_time
                        msg_time_ms = int((effective_msg_time + self._base_to_car_offset) * 1000)
                    else:
                        msg_time_ms = int(effective_msg_time * 1000)
                        
                    msgs_to_publish.append({
                        "time": msg_time_ms,
                        "canId": msg.can_id,
                        "data": list(msg.data)
                    })
                    raw_msg_queue.put_nowait({
                        "time_ms": msg_time_ms,
                        "can_id": msg.can_id,
                        "data": bytes(msg.data)
                    })
                    offset += 20
                
                if msgs_to_publish:
                    self.publish(REDIS_CAN_CHANNEL, json.dumps(msgs_to_publish))

                # Yield to the event loop so stats_publisher, heartbeat, etc.
                # get a chance to run even when packets arrive back-to-back.
                await asyncio.sleep(0)

        # Missing Packet Reporter Task
        async def missing_reporter():
            while True:
                await asyncio.sleep(MISSING_CHECK_INTERVAL)
                if missing_seqs:
                    # Only request what could still be in the 1-min buffer
                    # This is a guestimate based on seq numbers
                    logger.info(f"Requesting resend for {len(missing_seqs)} batches")
                    try:
                        reader, writer = await asyncio.open_connection(REMOTE_IP, TCP_PORT)
                        request = {"missing": sorted(list(missing_seqs))[:100]}
                        writer.write(json.dumps(request).encode())
                        await writer.drain()
                        
                        chunks = []
                        while True:
                            chunk = await reader.read(65536)
                            if not chunk:
                                break
                            chunks.append(chunk)
                        data = b"".join(chunks)
                        if not data: continue

                        resends = json.loads(data.decode())
                        stats["recovered"] += len(resends)
                        for item in resends:
                            seq = item['seq']
                            if seq in missing_seqs:
                                msgs = []
                                for m in item['msgs']:
                                    if is_pseudo_frame(m['id']):
                                        continue  # stale by now, and not CAN
                                    msg_time = m['t']
                                    base_pi_time = time.time()
                                    
                                    # For missing messages, just use the fallback jump logic 
                                    effective_msg_time = msg_time
                                    if self._car_internal_jump is not None:
                                        effective_msg_time -= self._car_internal_jump
                                        
                                    if effective_msg_time < 1742601600 and base_pi_time > _SYSTEM_CLOCK_TRUST_EPOCH:
                                        if self._base_to_car_offset is None:
                                            self._base_to_car_offset = base_pi_time - effective_msg_time
                                        msg_time_ms = int((effective_msg_time + self._base_to_car_offset) * 1000)
                                    else:
                                        msg_time_ms = int(effective_msg_time * 1000)
                                        
                                    msgs.append({
                                        "time": msg_time_ms,
                                        "canId": m['id'],
                                        "data": list(bytes.fromhex(m['d']))
                                    })
                                    raw_msg_queue.put_nowait({
                                        "time_ms": msg_time_ms,
                                        "can_id": m['id'],
                                        "data": bytes.fromhex(m['d'])
                                    })
                                if msgs:
                                    self.publish(REDIS_CAN_CHANNEL, json.dumps(msgs))
                                missing_seqs.remove(seq)
                                recovered_sec = missing_seq_seconds.pop(seq, int(time.time()))
                                # Update status map for visualization
                                if seq in self.status_map:
                                    self.status_map[seq] = 2 # Recovered via TCP
                                self._second_status[recovered_sec] = 2
                        
                        writer.close()
                        await writer.wait_closed()
                    except Exception as e:
                        logger.error(f"Failed to request resends: {e}")

        # Stats Publisher Task
        async def stats_publisher():
            while True:
                await asyncio.sleep(1)
                timescale_status = None
                redis_ok = self._redis_ok()
                timescale_raw = None
                if redis_ok:
                    try:
                        timescale_raw = self.redis_client.get("timescale:status")
                    except Exception as e:
                        logger.warning(f"Failed to read timescale:status from Redis: {e}")
                        redis_ok = False
                if timescale_raw:
                    try:
                        timescale_status = json.loads(timescale_raw)
                    except (json.JSONDecodeError, UnicodeDecodeError):
                        logger.warning(f"timescale:status contains invalid JSON: {timescale_raw!r}")
                payload = {
                    "type": "system_stats",
                    **stats,
                    "ecu_synced": self._ecu_synced,
                    "ecu_sync_source": self._sync_source,
                    "timescale": timescale_status,
                    "dbc_file": os.getenv("DBC_DISPLAY_NAME") or os.path.basename(os.getenv("DBC_FILE_PATH", "unknown")),
                    "car_time_synced": self._car_time_synced,
                    "base_clock_bad": self._base_clock_bad,
                    "last_udp_time": self.last_udp_time,
                    "car_alive": (time.time() - self.last_udp_time) < 5 if self.last_udp_time else False,
                    "second_buffer": [self._second_status.get(s, -1) for s in range(int(time.time()) - 59, int(time.time()) + 1)],
                    "own_git_hash": self._own_git_hash,
                    "car_git_hash": self._car_git_hash,
                    "remote_ip": os.getenv("REMOTE_IP", "unknown"),
                    "car_pi": self._car_pi_snapshot(),
                }
                health_snapshot = self._build_health_snapshot(payload, redis_ok, timescale_status)
                self._write_health_snapshot(health_snapshot)
                self.publish("system_stats", json.dumps(payload))
                # Prune second_status to last 120s to prevent unbounded growth
                cutoff = int(time.time()) - 120
                self._second_status = {s: v for s, v in self._second_status.items() if s >= cutoff}
                stats["received"] = 0
                stats["missing"] = 0
                stats["recovered"] = 0
                stats["messages"] = 0

        # Uplink Relay Task — subscribe to Redis can_uplink and forward to car via UDP
        async def uplink_relay():
            if not ENABLE_UPLINK:
                logger.info("Uplink relay DISABLED (set ENABLE_UPLINK=true to enable)")
                return

            logger.info("Uplink relay ENABLED — subscribing to can_uplink channel")
            uplink_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            uplink_seq = 0

            async def _relay(msg):
                nonlocal uplink_seq
                if msg['type'] != 'message':
                    return
                try:
                    data = redis_utils.decode_message(msg['data'])
                    uplink_msg = json.loads(data)

                    can_id = uplink_msg.get("canId")
                    can_data = uplink_msg.get("data", [])
                    ref = uplink_msg.get("ref", "unknown")

                    if can_id is None or not isinstance(can_id, int) or can_id < 0:
                        logger.warning(f"Uplink relay: invalid canId in ref={ref}")
                        return
                    if not isinstance(can_data, list) or len(can_data) < 1 or len(can_data) > 8:
                        logger.warning(f"Uplink relay: invalid data in ref={ref}")
                        return

                    # Pack as uplink UDP packet: 0xCAFE + seq + count(1) + CAN message
                    uplink_seq += 1
                    data_bytes = bytes(can_data) + b'\x00' * (8 - len(can_data))
                    can_msg = CANMessage(time.time(), can_id, data_bytes)

                    payload = UPLINK_MAGIC
                    payload += struct.pack("!QH", uplink_seq, 1)
                    payload += can_msg.pack()

                    try:
                        uplink_sock.sendto(payload, (REMOTE_IP, UDP_PORT))
                        logger.info(f"Uplink relayed to car: canId={can_id} ref={ref} seq={uplink_seq}")
                    except (PermissionError, OSError) as e:
                        logger.error(f"Uplink UDP send failed: {e}")

                except Exception as e:
                    logger.error(f"Uplink relay error: {e}")

            # Reconnect loop: the pump returns whenever the pubsub connection
            # goes silent past HEARTBEAT_STALE_S, and we re-subscribe here.
            try:
                while True:
                    r = None
                    try:
                        r = aioredis.from_url(REDIS_URL)
                        pubsub = r.pubsub()
                        await pubsub.subscribe(REDIS_UPLINK_CHANNEL, REDIS_HEARTBEAT_CHANNEL)
                        logger.info(f"Subscribed to Redis channels: {REDIS_UPLINK_CHANNEL}, {REDIS_HEARTBEAT_CHANNEL}")
                        await pump_pubsub_with_heartbeat(pubsub, _relay, log=logger)
                    except asyncio.CancelledError:
                        raise
                    except Exception as e:
                        logger.error(f"Uplink relay Redis error: {e}")
                        await asyncio.sleep(1.0)
                    finally:
                        if r is not None:
                            with contextlib.suppress(Exception):
                                await r.aclose()
            finally:
                uplink_sock.close()

        # Car Time Injector — pushes base station clock to car Pi via /set-time every 3s.
        # Safety gate: if base clock is before 2026-04-01, injection is blocked and
        # _base_clock_bad is set so the status page can warn the operator.
        _BASE_CLOCK_TRUST_EPOCH = 1743465600.0  # 2026-04-01 00:00:00 UTC
        _CAR_TIME_INJECT_INTERVAL = 3.0
        _CAR_STATUS_PORT = int(os.getenv("STATUS_PORT", "8080"))

        async def car_time_injector():
            import urllib.request
            await asyncio.sleep(5.0)  # Let base clock settle first
            unsynced_logged = False
            while True:
                now = time.time()
                if now < _BASE_CLOCK_TRUST_EPOCH:
                    self._base_clock_bad = True
                    self._car_time_synced = False
                    logger.warning(
                        f"Base clock is before 2026-04-01 ({now:.0f}). "
                        "Car time injection BLOCKED until base clock is corrected."
                    )
                elif not base_clock_may_set_car(_CAR_TIME_PUSH_REQUIRES_SYNC):
                    self._base_clock_bad = False
                    self._car_time_synced = False
                    if not unsynced_logged:
                        logger.info("Base clock has no NTP sync. Not setting the car's clock.")
                        unsynced_logged = True
                else:
                    unsynced_logged = False
                    self._base_clock_bad = False
                    time_str = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(now))
                    url = f"http://{REMOTE_IP}:{_CAR_STATUS_PORT}/set-time"
                    payload = json.dumps({"time": time_str}).encode()
                    try:
                        import urllib.error
                        req = urllib.request.Request(
                            url, data=payload,
                            headers={"Content-Type": "application/json"},
                            method="POST",
                        )
                        loop = asyncio.get_running_loop()
                        resp = await loop.run_in_executor(
                            None,
                            lambda: urllib.request.urlopen(req, timeout=5)
                        )
                        resp.read()
                        self._car_time_synced = True
                        logger.info(f"Car Pi clock set to {time_str} UTC")
                    except urllib.error.HTTPError as e:
                        self._car_time_synced = False
                        logger.warning(f"Car rejected time injection ({e.code}): {e.read().decode(errors='replace')}")
                    except urllib.error.URLError as e:
                        self._car_time_synced = False
                        logger.debug(f"Car unreachable for time injection — car may be off ({url}: {e.reason})")
                    except Exception as e:
                        self._car_time_synced = False
                        logger.warning(f"Car time injection error ({url}): {e}")
                await asyncio.sleep(_CAR_TIME_INJECT_INTERVAL)

        async def version_checker():
            import urllib.request, urllib.error
            await asyncio.sleep(8.0)  # stagger from time injector
            while True:
                url = f"http://{REMOTE_IP}:{_CAR_STATUS_PORT}/version"
                try:
                    loop = asyncio.get_running_loop()
                    resp = await loop.run_in_executor(
                        None, lambda: urllib.request.urlopen(url, timeout=5)
                    )
                    data = json.loads(resp.read().decode())
                    self._car_git_hash = data.get("git_hash", "unknown")
                    if self._car_git_hash != self._own_git_hash:
                        logger.warning(
                            f"Version mismatch: base={self._own_git_hash} car={self._car_git_hash}"
                        )
                except urllib.error.URLError:
                    pass  # car offline — logged by time injector already
                except Exception as e:
                    logger.debug(f"Version check error: {e}")
                await asyncio.sleep(30.0)

        # Base mode has a real Redis server; create an async client for the
        # heartbeat writer. The writer publishes on the heartbeat channel every
        # 1s so pubsub subscribers can detect a dead subscription and reconnect.
        _async_redis = aioredis.from_url(REDIS_URL)
        tasks = [udp_receiver(), missing_reporter(), stats_publisher(), raw_csv_logger(), car_time_injector(), version_checker(), utils.heartbeat_coro(self.telemetry_event), run_heartbeat_writer(_async_redis)]
        if ENABLE_UPLINK:
            tasks.append(uplink_relay())
        await asyncio.gather(*tasks)

    async def start(self):
        role = self.detect_role()
        if role == "car":
            await self.run_car()
        else:
            await self.run_base()

if __name__ == "__main__":
    node = TelemetryNode()
    asyncio.run(node.start())
