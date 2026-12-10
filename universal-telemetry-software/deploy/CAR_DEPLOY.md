# Car RPi Deployment

The car runs the telemetry stack **natively via systemd** — no Docker, no Redis required.

Minimal footprint: reads `can0`, batches UDP to the base station, serves a TCP resend buffer,
and runs a local WebSocket bridge on port 9080 for direct PECAN connections when hotspotted.

---

## First-time install

`sudo ./setup.sh --car` does all of this, the CAN recorder install, and the rest of the Pi's setup (static IP, Tailscale, NoMachine). To install only the car services by hand:

```bash
# 1. Clone the repo
git clone https://github.com/western-formula-racing/data-acquisition.git /home/base/data-acquisition
cd /home/base/data-acquisition/universal-telemetry-software

# 2. Set up the CAN HAT (overlay and can0.service); reboot when it asks
sudo ./setup-socketcan.sh

# 3. Install uv (if not already installed)
curl -LsSf https://astral.sh/uv/install.sh | sh

# 4. Sync Python dependencies (needs internet; only once per code change).
#    lgpio has no wheel for Python 3.13, so uv builds it, which needs these:
sudo apt install -y swig liblgpio-dev python3-dev build-essential
uv sync

# 5. Install the systemd service and stamp the current git hash into the installed copy
sudo cp deploy/car-telemetry.service /etc/systemd/system/
sudo sed -i "s/GIT_HASH=.*/GIT_HASH=$(git rev-parse --short HEAD)/" /etc/systemd/system/car-telemetry.service
sudo systemctl daemon-reload
sudo systemctl enable car-telemetry
sudo systemctl start car-telemetry
```

The unit assumes user `base` and `/home/base/data-acquisition`. `setup.sh` fills in the right values automatically. If you install by hand on a Pi that differs, change `User=`, `WorkingDirectory=` and `ExecStart=`.

---

## CAN recording

The telemetry service above records no CAN frames. Install the on-board CAN recorder as well, following [CAN_RECORDER.md](CAN_RECORDER.md).

## Car Pi temperature

The telemetry service reads the Pi's CPU temperature every second and sends it to the base, which shows it in PECAN's System Link. It never goes on the CAN bus. Each reading also goes in `~/car-pi-stats/run-NNNNNN.csv`, one file per service start, with `pi_time_ms,uptime_s,cpu_temp_c`. Set `PI_STATS_DIR` in the service to keep them elsewhere. The Pi's clock can be wrong at boot, so `uptime_s`, counted from boot, is the reliable time within a file.

---

## Day-to-day commands

```bash
# Start / stop / restart
sudo systemctl start car-telemetry
sudo systemctl stop car-telemetry
sudo systemctl restart car-telemetry

# Live logs
journalctl -u car-telemetry -f

# Check status
systemctl status car-telemetry
```

---

## After a code update

```bash
cd /home/base/data-acquisition
git pull
cd universal-telemetry-software
uv sync

# Re-stamp the git hash so the version checker on the base shows the right value
sudo sed -i "s/GIT_HASH=.*/GIT_HASH=$(git rev-parse --short HEAD)/" /etc/systemd/system/car-telemetry.service
sudo systemctl daemon-reload
sudo systemctl restart car-telemetry
```

Telemetry restarts don't affect the recorder. If `src/can_recorder.py` or `src/canlog.py` changed, also run `sudo systemctl restart can-recorder` between sessions, which starts a new run.

---

## Network

| Role | IP | Set on |
|------|----|--------|
| Car RPi | `10.71.1.10` | RPi static LAN config |
| Base station | `10.71.1.20` | Laptop static LAN config |

The car sends UDP to `REMOTE_IP=10.71.1.20` (hardcoded in `car-telemetry.service`).

---

## Ports

| Port | Protocol | Purpose |
|------|----------|---------|
| 5005 | UDP | CAN data stream → base |
| 5006 | TCP | Packet resend server (base pulls missing batches) |
| 8080 | HTTP | Status page (`/`, `/version`, `/set-time`). **Base station only**: the car doesn't start this server, so the base's clock push and version check can't reach the car |
| 8081 | HTTP | Video quality control — `POST /video/quality` (when `ENABLE_VIDEO=true`) |
| 9080 | WS | PECAN WebSocket (direct connection when hotspotted) |

## Video

When `ENABLE_VIDEO=true`, the car runs ffmpeg to push H.264 to MediaMTX on the base station via RTSP. A lightweight HTTP control server on port 8081 lets Pecan change quality presets at runtime without restarting the service.

**Quality presets** (POST to `http://10.71.1.10:8081/video/quality`):
```json
{"quality": "low"}    // 640x360 @ 500kbps
{"quality": "medium"} // 848x480 @ 800kbps  (default)
{"quality": "high"}   // 1280x720 @ 2000kbps
```

**Camera focus** (USB cameras with autofocus):
```bash
v4l2-ctl --device /dev/video0 --set-ctrl focus_automatic_continuous=0
v4l2-ctl --device /dev/video0 --set-ctrl focus_absolute=40
```

---

## Hotspot / direct PECAN connection

When the car Pi is hotspotted and a laptop connects directly to it, PECAN can connect to
`ws://<car-ip>:9080` to receive live data without the base station. The WS bridge uses an
in-process queue — no Redis needed.

---

## Base station

The base station runs via Docker. Use `docker-compose.macbook-base.yml` on a MacBook
(full stack with TimescaleDB) or `docker-compose.rpi-base.yml` on a Pi (ephemeral, no DB):

```bash
cd universal-telemetry-software

# MacBook — full stack
docker compose -f deploy/docker-compose.macbook-base.yml up -d

# Pi — lightweight
docker compose -f deploy/docker-compose.rpi-base.yml up -d
```

---

## Troubleshooting

**Service fails to start:** Check `journalctl -u car-telemetry -e`. Common causes:
- `can0` not up — run `sudo ip link set can0 up type can bitrate 500000 restart-ms 100` or check CAN hat wiring
- `uv sync` not run after a code update — Python deps missing

**Git hash on the car is out of date:** The base's mismatch banner can't currently warn you, because the car doesn't serve `/version`. Re-stamp and restart after each update:
```bash
sudo sed -i "s/GIT_HASH=.*/GIT_HASH=$(git rev-parse --short HEAD)/" /etc/systemd/system/car-telemetry.service
sudo systemctl daemon-reload && sudo systemctl restart car-telemetry
```

**Status page shows car not connected:** Base isn't receiving UDP from `10.71.1.10:5005`.
Verify both ends have the right static IPs and that `REMOTE_IP` in `car-telemetry.service` matches the base.
