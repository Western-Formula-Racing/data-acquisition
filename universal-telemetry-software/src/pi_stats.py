"""
The car Pi's own health, sent to the base with the CAN frames.

The Pi's temperature isn't on the CAN bus, so the car puts it in its UDP stream as a
pseudo-frame with an ID no CAN frame can have. It never goes on the bus. The base takes
it out of the stream and reports it in ``system_stats`` as ``car_pi``, which PECAN shows
as "Car Pi". The CAN recorder only records the bus, so the car also keeps its own CSV.

Standard library only.
"""
import logging
import os
import re
import struct
import time

logger = logging.getLogger(__name__)

# A CAN ID has at most 29 bits, so anything above that can't come from the bus.
MAX_CAN_ID = 0x1FFFFFFF
PI_STATS_ID = 0x40000001

THERMAL_PATH = "/sys/class/thermal/thermal_zone0/temp"
PI_STATS_DIR = os.path.expanduser(os.getenv("PI_STATS_DIR", "~/car-pi-stats"))
# Sent every second; every fifth reading goes in the CSV.
PI_STATS_INTERVAL_S = 1.0
PI_STATS_LOG_EVERY = 5

# Bytes 0-1: CPU temperature in 0.01 °C, little-endian signed. Bytes 2-6: zero.
# Byte 7: the layout's version, so the base can refuse one it doesn't know.
_LAYOUT = struct.Struct("<h5xB")
_LAYOUT_VERSION = 1
_NO_READING = -32768


def is_pseudo_frame(can_id: int) -> bool:
    """True for frames the car made up, which must not be treated as CAN."""
    return can_id > MAX_CAN_ID


def read_cpu_temp_c(path: str = THERMAL_PATH) -> float | None:
    """The SoC temperature, or None where there is no such sensor."""
    try:
        with open(path) as f:
            return int(f.read().strip()) / 1000.0
    except (OSError, ValueError):
        return None


def pack_pi_stats(cpu_temp_c: float | None) -> bytes:
    raw = _NO_READING if cpu_temp_c is None else max(-32767, min(32767, round(cpu_temp_c * 100)))
    return _LAYOUT.pack(raw, _LAYOUT_VERSION)


def unpack_pi_stats(data: bytes) -> dict | None:
    """The readings in a pseudo-frame, or None if it isn't a layout this code knows."""
    if len(data) != _LAYOUT.size:
        return None
    raw, version = _LAYOUT.unpack(data)
    if version != _LAYOUT_VERSION:
        return None
    return {"cpu_temp_c": None if raw == _NO_READING else raw / 100}


def _uptime_s() -> float:
    clock = getattr(time, "CLOCK_BOOTTIME", time.CLOCK_MONOTONIC)
    return time.clock_gettime(clock)


class PiStatsLog:
    """
    One CSV per telemetry start: ``run-NNNNNN.csv``, numbered from what is on disk
    because the Pi's clock can't be trusted at boot. ``uptime_s`` counts from boot, so
    rows still line up within a boot when ``pi_time_ms`` is wrong. A full or read-only
    card turns the log off with one warning; the readings still go to the base.
    """

    def __init__(self, directory: str = PI_STATS_DIR):
        self.directory = directory
        self.path: str | None = None
        self._file = None
        self._failed = False

    def _open(self):
        os.makedirs(self.directory, exist_ok=True)
        runs = [int(m.group(1)) for name in os.listdir(self.directory)
                if (m := re.fullmatch(r"run-(\d{6})\.csv", name))]
        self.path = os.path.join(self.directory, f"run-{max(runs, default=0) + 1:06d}.csv")
        self._file = open(self.path, "x", newline="")  # "x": an old run is never reopened
        self._file.write("pi_time_ms,uptime_s,cpu_temp_c\n")
        self._file.flush()
        logger.info(f"Logging the car Pi's temperature to {self.path}")

    def write(self, cpu_temp_c: float | None, now: float | None = None, uptime_s: float | None = None):
        if self._failed:
            return
        try:
            if self._file is None:
                self._open()
            now = time.time() if now is None else now
            uptime_s = _uptime_s() if uptime_s is None else uptime_s
            temp = "" if cpu_temp_c is None else f"{cpu_temp_c:.2f}"
            self._file.write(f"{int(now * 1000)},{uptime_s:.1f},{temp}\n")
            self._file.flush()
        except OSError as e:
            self._failed = True
            logger.warning(f"Car Pi temperature log stopped: {e}")

    def close(self):
        if self._file is not None:
            self._file.close()
            self._file = None
