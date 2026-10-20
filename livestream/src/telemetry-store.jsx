// telemetry-store.jsx — normalizes decoded CAN frames into a flat "live values"
// snapshot keyed by signal name, plus a short history buffer for waveforms.

// WFR25.dbc signal names — aliases used by overlay widgets → actual DBC signal keys.
// Entry format: 'DBC_Signal_Name'  or  ['DBC_Signal_Name', scale]
// scale is applied by get() and getHistory() so waveforms and readouts are consistent.
// Throttle/Brake: DBC factor is 0.01, Candied gives 0.0–1.0 → scale *100 to get %.
const SIGNAL_ALIASES = {
  rpm:        'INV_Fast_Motor_Speed',
  motor_speed:'INV_Fast_Motor_Speed',
  throttle:   ['Throttle',     100],  // DBC factor 0.01 → *100 = %
  brake:      ['Brake_Percent', 100], // DBC factor 0.01 → *100 = %
  steer:      null,                   // not available in WFR25
  soc:        'Pack_SOC',
  pack_v:     'Pack_Inst_Voltage',
  pack_i:     'Pack_Current',
  pack_t:     'High_Temperature',
  torch_t:    ['M1_Thermistor1', 0.001],  // TORCH BMS cell temp (DBC scale 0.001 → °C)
  coolant_t:  'INV_Coolant_Temp',         // INV cooling temp (M162, °C)
  dc_bus:     'INV_DC_Bus_Voltage',       // INV DC bus (M167, V)
  ax:         'Front_Accel_X',
  ay:         'Front_Accel_Y',
  az:         'Front_Accel_Z',
  yaw:        'Front_Gyro_Z',
};

// Synthetic closed circuit for the broadcast minimap. The shape is invented
// (straights and a few corners), not a trace of a real-world track.
// Coordinates are plan units; TrackMap fits them with a uniform scale.
function lerpPoint(a, b, t) {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    heading: Math.atan2(b.y - a.y, b.x - a.x),
  };
}

function filletClosed(pts, radius) {
  const n = pts.length;
  const out = [];
  const push = (p) => {
    const last = out[out.length - 1];
    if (last && Math.hypot(last.x - p.x, last.y - p.y) < 0.4) return;
    out.push(p);
  };
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    const len1 = Math.hypot(prev.x - curr.x, prev.y - curr.y) || 1;
    const len2 = Math.hypot(next.x - curr.x, next.y - curr.y) || 1;
    const u1x = (prev.x - curr.x) / len1;
    const u1y = (prev.y - curr.y) / len1;
    const u2x = (next.x - curr.x) / len2;
    const u2y = (next.y - curr.y) / len2;
    const dot = Math.max(-1, Math.min(1, u1x * u2x + u1y * u2y));
    const angle = Math.acos(dot);
    if (!(angle > 0.2 && angle < Math.PI - 0.08)) {
      push({ x: curr.x, y: curr.y });
      continue;
    }
    const tanHalf = Math.tan(angle / 2);
    let r = radius;
    let tDist = r / tanHalf;
    const maxT = Math.min(len1, len2) * 0.45;
    if (!(tDist > 0) || tDist > maxT) {
      tDist = maxT;
      r = tDist * tanHalf;
    }
    const start = { x: curr.x + u1x * tDist, y: curr.y + u1y * tDist };
    const end = { x: curr.x + u2x * tDist, y: curr.y + u2y * tDist };
    const bx = u1x + u2x;
    const by = u1y + u2y;
    const bl = Math.hypot(bx, by) || 1;
    const sinHalf = Math.sin(angle / 2) || 1;
    const center = {
      x: curr.x + (bx / bl) * (r / sinHalf),
      y: curr.y + (by / bl) * (r / sinHalf),
    };
    const a0 = Math.atan2(start.y - center.y, start.x - center.x);
    const a1 = Math.atan2(end.y - center.y, end.x - center.x);
    let sweep = a1 - a0;
    while (sweep > Math.PI) sweep -= Math.PI * 2;
    while (sweep < -Math.PI) sweep += Math.PI * 2;
    const steps = Math.max(4, Math.min(24, Math.ceil(Math.abs(sweep) / (Math.PI / 14))));
    for (let s = 0; s <= steps; s++) {
      const a = a0 + sweep * (s / steps);
      push({ x: center.x + Math.cos(a) * r, y: center.y + Math.sin(a) * r });
    }
  }
  return out;
}

function buildTrackCircuit() {
  // Clockwise. Long bottom straight, right hairpin, top kink, left turn.
  const waypoints = [
    { x: 36, y: 228 },
    { x: 160, y: 240 },
    { x: 310, y: 226 },
    { x: 400, y: 176 },
    { x: 418, y: 96 },
    { x: 348, y: 32 },
    { x: 230, y: 18 },
    { x: 150, y: 52 },
    { x: 104, y: 16 },
    { x: 48, y: 68 },
    { x: 16, y: 148 },
    { x: 26, y: 200 },
  ];
  const points = filletClosed(waypoints, 30);
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y));
  }
  const closing = Math.hypot(
    points[0].x - points[points.length - 1].x,
    points[0].y - points[points.length - 1].y,
  );
  const length = cum[cum.length - 1] + closing;

  function pointAt(progress) {
    const u = ((progress % 1) + 1) % 1;
    const target = u * length;
    if (target >= cum[cum.length - 1]) {
      const span = closing || 1;
      return lerpPoint(points[points.length - 1], points[0], (target - cum[cum.length - 1]) / span);
    }
    let lo = 1;
    let hi = cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    const span = cum[lo] - cum[lo - 1] || 1;
    return lerpPoint(points[lo - 1], points[lo], (target - cum[lo - 1]) / span);
  }

  return { points, length, pointAt };
}

const TRACK_CIRCUIT = buildTrackCircuit();

// Resolve an alias to { key, scale }
function resolveAlias(aliasOrName) {
  const a = SIGNAL_ALIASES[aliasOrName];
  if (a === undefined) return { key: aliasOrName, scale: 1 };
  if (a === null)      return { key: null, scale: 1 };
  if (Array.isArray(a)) return { key: a[0], scale: a[1] ?? 1 };
  return { key: a, scale: 1 };
}

function createStore() {
  const live = {};          // { signalName: {value, unit, t} }
  const history = {};       // { signalName: [{t,v}, ...] }  ring buffer
  const listeners = new Set();
  let msgCount = 0;
  let lastCanTs = 0;

  const HIST_MS = 10_000;

  function ingest(decoded) {
    if (!decoded) return;
    const frames = Array.isArray(decoded) ? decoded : [decoded];
    const now = Date.now();
    for (const f of frames) {
      if (!f || !f.signals) continue;
      msgCount++;
      lastCanTs = now;
      for (const [name, sig] of Object.entries(f.signals)) {
        const v = sig.sensorReading ?? sig.value; // sensorReading matches Pecan's canProcessor.ts
        if (typeof v !== 'number' || !isFinite(v)) continue;
        live[name] = { value: v, unit: sig.unit ?? '', t: now, msgName: f.messageName };
        if (!history[name]) history[name] = [];
        const h = history[name];
        h.push({ t: now, v });
        const cutoff = now - HIST_MS;
        while (h.length && h[0].t < cutoff) h.shift();
      }
    }
    listeners.forEach((fn) => fn());
  }

  function get(aliasOrName) {
    const { key, scale } = resolveAlias(aliasOrName);
    if (!key) return undefined;
    const entry = live[key];
    if (!entry || scale === 1) return entry;
    return { ...entry, value: entry.value * scale };
  }

  function getHistory(aliasOrName) {
    const { key, scale } = resolveAlias(aliasOrName);
    if (!key) return [];
    const h = history[key] ?? [];
    if (scale === 1) return h;
    return h.map((p) => ({ ...p, v: p.v * scale }));
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function stats() {
    return { msgCount, lastCanTs };
  }

  function clear() {
    for (const key of Object.keys(live)) delete live[key];
    listeners.forEach((fn) => fn());
  }

  // Synthetic minimap state. Not a CAN frame — the DBC has no GPS signals,
  // and these keys never go through the decoder.
  function setTrack(progress) {
    if (typeof progress !== 'number' || !isFinite(progress)) return;
    const u = ((progress % 1) + 1) % 1;
    const p = TRACK_CIRCUIT.pointAt(u);
    const now = Date.now();
    live.track_x = { value: p.x, unit: '', t: now };
    live.track_y = { value: p.y, unit: '', t: now };
    live.track_heading = { value: p.heading, unit: 'rad', t: now };
    live.lap_progress = { value: u, unit: '', t: now };
    listeners.forEach((fn) => fn());
  }

  return { ingest, get, getHistory, subscribe, stats, live, history, clear, setTrack };
}

// A global singleton keeps any overlay widget in sync with the WS pipeline.
const telemetryStore = createStore();

// React hook: re-renders the subscribing component on any telemetry update,
// throttled to ~30fps so the DOM doesn't burn at 200+Hz.
function useTelemetry() {
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    let raf = 0;
    let dirty = false;
    const flush = () => { dirty = false; setTick((n) => n + 1); };
    const unsub = telemetryStore.subscribe(() => {
      if (dirty) return;
      dirty = true;
      raf = requestAnimationFrame(flush);
    });
    return () => { unsub(); cancelAnimationFrame(raf); };
  }, []);
  return telemetryStore;
}

Object.assign(window, { telemetryStore, useTelemetry, SIGNAL_ALIASES, TRACK_CIRCUIT });
