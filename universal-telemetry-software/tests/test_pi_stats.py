"""
The car Pi's temperature: its pseudo-frame, its CSV, and how the base reads it.
"""
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from src.data import CANMessage, TelemetryNode
from src.pi_stats import (
    MAX_CAN_ID,
    PI_STATS_ID,
    PiStatsLog,
    is_pseudo_frame,
    pack_pi_stats,
    read_cpu_temp_c,
    unpack_pi_stats,
)


class TestFrame:
    def test_round_trip(self):
        assert unpack_pi_stats(pack_pi_stats(61.237)) == {"cpu_temp_c": 61.24}

    def test_no_sensor(self):
        assert unpack_pi_stats(pack_pi_stats(None)) == {"cpu_temp_c": None}

    def test_out_of_range_is_clamped_not_wrapped(self):
        assert unpack_pi_stats(pack_pi_stats(1000.0)) == {"cpu_temp_c": 327.67}
        assert unpack_pi_stats(pack_pi_stats(-1000.0)) == {"cpu_temp_c": -327.67}

    def test_fits_a_can_message(self):
        data = pack_pi_stats(55.0)
        assert len(data) == 8
        msg = CANMessage.unpack(CANMessage(1.5, PI_STATS_ID, data).pack())
        assert msg.can_id == PI_STATS_ID
        assert unpack_pi_stats(bytes(msg.data)) == {"cpu_temp_c": 55.0}

    def test_unknown_layout_is_refused(self):
        data = bytearray(pack_pi_stats(55.0))
        data[7] = 2
        assert unpack_pi_stats(bytes(data)) is None
        assert unpack_pi_stats(b"\x00" * 7) is None

    def test_no_can_id_counts_as_pseudo(self):
        assert not is_pseudo_frame(0x7D2)
        assert not is_pseudo_frame(0x18FF50E5)
        assert not is_pseudo_frame(MAX_CAN_ID)
        assert is_pseudo_frame(PI_STATS_ID)


class TestReadTemp:
    def test_reads_millidegrees(self, tmp_path):
        path = tmp_path / "temp"
        path.write_text("48312\n")
        assert read_cpu_temp_c(str(path)) == 48.312

    def test_missing_or_garbage_is_none(self, tmp_path):
        assert read_cpu_temp_c(str(tmp_path / "missing")) is None
        bad = tmp_path / "bad"
        bad.write_text("hot")
        assert read_cpu_temp_c(str(bad)) is None


class TestLog:
    def test_each_start_is_a_new_numbered_run(self, tmp_path):
        first = PiStatsLog(str(tmp_path))
        first.write(50.5, now=1000.0, uptime_s=12.34)
        first.close()
        second = PiStatsLog(str(tmp_path))
        second.write(None, now=1001.0, uptime_s=13.0)
        second.close()

        assert sorted(os.listdir(tmp_path)) == ["run-000001.csv", "run-000002.csv"]
        assert (tmp_path / "run-000001.csv").read_text() == "pi_time_ms,uptime_s,cpu_temp_c\n1000000,12.3,50.50\n"
        assert (tmp_path / "run-000002.csv").read_text().splitlines()[1] == "1001000,13.0,"

    def test_numbering_follows_the_highest_run(self, tmp_path):
        (tmp_path / "run-000007.csv").write_text("old")
        (tmp_path / "notes.txt").write_text("ignored")
        log = PiStatsLog(str(tmp_path))
        log.write(40.0, now=1.0, uptime_s=1.0)
        assert log.path.endswith("run-000008.csv")
        assert (tmp_path / "run-000007.csv").read_text() == "old"

    def test_a_failure_stops_the_log_once(self, tmp_path, caplog):
        blocked = tmp_path / "file"
        blocked.write_text("")  # a file where the directory should be
        log = PiStatsLog(str(blocked / "logs"))
        log.write(40.0)
        log.write(41.0)
        assert sum("temperature log stopped" in r.message for r in caplog.records) == 1


class TestBase:
    def _node(self):
        node = object.__new__(TelemetryNode)
        node._car_pi = None
        return node

    def test_reports_the_latest_reading(self):
        node = self._node()
        node._handle_pseudo_frame(PI_STATS_ID, pack_pi_stats(62.5))
        assert node._car_pi_snapshot() == {"cpu_temp_c": 62.5}

    def test_stale_reading_is_dropped(self):
        node = self._node()
        node._handle_pseudo_frame(PI_STATS_ID, pack_pi_stats(62.5))
        node._car_pi["received_at"] = time.time() - 11
        assert node._car_pi_snapshot() is None

    def test_nothing_before_the_first_reading(self):
        assert self._node()._car_pi_snapshot() is None

    def test_unknown_pseudo_frames_are_ignored(self):
        node = self._node()
        node._handle_pseudo_frame(PI_STATS_ID + 1, pack_pi_stats(62.5))
        assert node._car_pi_snapshot() is None
