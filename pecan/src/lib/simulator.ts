/**
 * Plays a CAN log in this browser as if it were the car, for working on pages without one.
 *
 * Frames go through the same decoding as the live feed, stamped with the current time, at
 * the log's own pace, on a loop. While it plays, the live feed's messages are dropped and
 * the live history is cleared on start and stop, so nothing simulated passes for the car.
 * The file is kept in IndexedDB, so a reload picks the simulation back up.
 */
import { useSyncExternalStore } from "react";
import type { ReplayFrame } from "../types/replay";
import { parseReplayFile } from "../utils/replayParser";
import { webSocketService } from "../services/WebSocketService";
import { dataStore } from "./DataStore";

export type SimulationStatus = "off" | "loading" | "playing";

export interface SimulationState {
  status: SimulationStatus;
  fileName: string | null;
  /** Why the last start failed, until the next start or stop. */
  error: string | null;
  durationMs: number;
  /** How far into the log playback is, updated once a second. */
  positionMs: number;
  speed: number;
}

export const SIMULATION_SPEEDS = [0.5, 1, 2, 4] as const;

const TICK_MS = 50;
/** On screen, frames this late are skipped: the page can't keep up, so it shows the present. */
const MAX_LAG_MS = 1000;
/**
 * A hidden tab's timers run once a second, and after five minutes as little as once a
 * minute. What a hidden spell missed is sent rather than skipped, which drew straight lines
 * over the gap, up to this far back. Past it, as after the laptop slept, it skips ahead.
 */
const MAX_HIDDEN_LAG_MS = 90_000;
/** Back on screen, what's owed goes out in slices, so it doesn't stall the page. */
const MAX_FRAMES_PER_TICK_VISIBLE = 5_000;
/** Hidden, a tick may be a minute apart; this is about a minute of the 2025 log at 1x. */
const MAX_FRAMES_PER_TICK_HIDDEN = 120_000;
const ACTIVE_KEY = "pecan:simulation:active";
const SPEED_KEY = "pecan:simulation:speed";
const DB_NAME = "pecan-simulation";
const DB_STORE = "files";
const DB_KEY = "last";

/** The first index whose time is after `t`, in times sorted ascending. */
function firstIndexAfter(times: ArrayLike<number>, t: number, from = 0): number {
  let lo = from;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Which frames are due by `logNow`, continuing from `index`. Frames more than `maxLagMs`
 * behind are skipped. At most `maxFrames` go at once; the rest stay due for the next tick.
 */
export function dueRange(
  times: ArrayLike<number>,
  index: number,
  logNow: number,
  maxLagMs: number,
  maxFrames = Infinity
): { start: number; end: number } {
  const due = Math.max(index, firstIndexAfter(times, logNow, index));
  const start = Math.min(due, Math.max(index, firstIndexAfter(times, logNow - maxLagMs - 1e-9, index)));
  return { start, end: Math.min(due, start + maxFrames) };
}

/** "m:ss" for a playback position. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function hexToBytes(hex: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i + 1 < hex.length; i += 2) {
    const byte = parseInt(hex.slice(i, i + 2), 16);
    bytes.push(Number.isNaN(byte) ? 0 : byte);
  }
  return bytes;
}

// ── State ───────────────────────────────────────────────────────────────────

function readSpeed(): number {
  const saved = Number(localStorage.getItem(SPEED_KEY));
  return (SIMULATION_SPEEDS as readonly number[]).includes(saved) ? saved : 1;
}

let state: SimulationState = {
  status: "off",
  fileName: null,
  error: null,
  durationMs: 0,
  positionMs: 0,
  speed: readSpeed(),
};
const listeners = new Set<() => void>();

function setState(patch: Partial<SimulationState>) {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

export function getSimulation(): SimulationState {
  return state;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSimulation(): SimulationState {
  return useSyncExternalStore(subscribe, getSimulation);
}

// ── Playback ────────────────────────────────────────────────────────────────

let frames: ReplayFrame[] = [];
let times = new Float64Array(0);
let index = 0;
/** Log time at `anchorWall`, so a speed change doesn't jump. */
let anchorLog = 0;
let anchorWall = 0;
let batchesThisSecond = 0;
/** Frames up to this log time were due while the tab was hidden, so they're sent, not skipped. */
let owedUntilLog = -Infinity;
let lastTickHidden = false;
let tickTimer: ReturnType<typeof setInterval> | null = null;
let statsTimer: ReturnType<typeof setInterval> | null = null;
/** Bumped by every start and stop, so a slow load can't start after it was cancelled. */
let generation = 0;

function logNow(): number {
  return anchorLog + (performance.now() - anchorWall) * state.speed;
}

function tick() {
  if (index >= times.length) {
    index = 0;
    anchorLog = times[0];
    anchorWall = performance.now();
    owedUntilLog = -Infinity;
  }
  const now = logNow();
  const hidden = document.visibilityState === "hidden";
  // The first tick back on screen still owes what built up since the last hidden one.
  if (hidden || lastTickHidden) owedUntilLog = now;
  lastTickHidden = hidden;
  const owed = index < times.length && times[index] <= owedUntilLog;
  const { start, end } = dueRange(
    times,
    index,
    now,
    (hidden || owed ? MAX_HIDDEN_LAG_MS : MAX_LAG_MS) * state.speed,
    hidden ? MAX_FRAMES_PER_TICK_HIDDEN : owed ? MAX_FRAMES_PER_TICK_VISIBLE : Infinity
  );
  index = end;
  if (end <= start) return;

  const wallNow = Date.now();
  const messages = [];
  for (let i = start; i < end; i++) {
    const frame = frames[i];
    messages.push({
      time: Math.round(wallNow - (now - frame.tRelMs) / state.speed),
      canId: frame.canId,
      data: hexToBytes(frame.dataHex),
    });
  }
  batchesThisSecond++;
  void webSocketService.injectSimulated({ type: "can_data", messages });
}

/** Link stats like a base station's, so pages that check the link read as connected. */
function sendStats() {
  void webSocketService.injectSimulated({
    type: "system_stats",
    received: batchesThisSecond,
    missing: 0,
    recovered: 0,
    car_alive: true,
  });
  batchesThisSecond = 0;
  setState({ positionMs: Math.max(0, Math.min(logNow(), times[times.length - 1]) - times[0]) });
}

function stopTimers() {
  if (tickTimer !== null) clearInterval(tickTimer);
  if (statsTimer !== null) clearInterval(statsTimer);
  tickTimer = null;
  statsTimer = null;
}

function sortedByTime(list: ReplayFrame[]): ReplayFrame[] {
  for (let i = 1; i < list.length; i++) {
    if (list[i].tRelMs < list[i - 1].tRelMs) return [...list].sort((a, b) => a.tRelMs - b.tRelMs);
  }
  return list;
}

/** Plays `file` in place of the live feed, replacing any simulation already playing. */
export async function startSimulation(file: File): Promise<void> {
  const mine = ++generation;
  stopTimers();
  setState({ status: "loading", fileName: file.name, error: null });

  let parsed: ReplayFrame[] = [];
  let error: string | null = null;
  try {
    const result = await parseReplayFile(file);
    if (result.errors.length > 0) error = result.errors[0].message;
    else if (result.frames.length === 0) error = "There are no CAN frames in this file.";
    else parsed = result.frames;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  if (mine !== generation) return;
  if (error !== null) {
    endSimulation();
    setState({ error: `Couldn't play ${file.name}: ${error}` });
    return;
  }

  frames = sortedByTime(parsed);
  times = Float64Array.from(frames, (frame) => frame.tRelMs);
  index = 0;
  anchorLog = times[0];
  anchorWall = performance.now();
  batchesThisSecond = 0;
  owedUntilLog = -Infinity;
  lastTickHidden = false;

  webSocketService.setSimulating(true);
  dataStore.clear("live");
  tickTimer = setInterval(tick, TICK_MS);
  statsTimer = setInterval(sendStats, 1000);
  setState({ status: "playing", durationMs: times[times.length - 1] - times[0], positionMs: 0 });

  localStorage.setItem(ACTIVE_KEY, "1");
  void rememberFile(file);
}

function endSimulation() {
  stopTimers();
  frames = [];
  times = new Float64Array(0);
  if (webSocketService.isSimulating()) {
    webSocketService.setSimulating(false);
    dataStore.clear("live");
  }
  localStorage.removeItem(ACTIVE_KEY);
  void forgetFile();
  setState({ status: "off", fileName: null, error: null, durationMs: 0, positionMs: 0 });
}

/** Back to the live feed. */
export function stopSimulation(): void {
  generation++;
  endSimulation();
}

export function setSimulationSpeed(speed: number): void {
  if (!(SIMULATION_SPEEDS as readonly number[]).includes(speed)) return;
  if (state.status === "playing") {
    anchorLog = logNow();
    anchorWall = performance.now();
  }
  localStorage.setItem(SPEED_KEY, String(speed));
  setState({ speed });
}

let resuming: Promise<void> | null = null;

/** After a reload, carries on with the file that was playing. Runs once per page load. */
export function resumeSimulation(): Promise<void> {
  resuming ??= (async () => {
    if (localStorage.getItem(ACTIVE_KEY) !== "1" || state.status !== "off") return;
    const file = await loadRememberedFile();
    if (file && localStorage.getItem(ACTIVE_KEY) === "1") await startSimulation(file);
    else localStorage.removeItem(ACTIVE_KEY);
  })();
  return resuming;
}

// ── The file, kept for reloads ──────────────────────────────────────────────

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(DB_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  try {
    const db = await openDb();
    return await new Promise<T>((resolve, reject) => {
      const request = run(db.transaction(DB_STORE, mode).objectStore(DB_STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).finally(() => db.close());
  } catch (error) {
    console.warn("[Simulation] Couldn't use IndexedDB:", error);
    return null;
  }
}

function rememberFile(file: File) {
  return withStore("readwrite", (store) => store.put(file, DB_KEY));
}

function forgetFile() {
  return withStore("readwrite", (store) => store.delete(DB_KEY));
}

async function loadRememberedFile(): Promise<File | null> {
  const file = await withStore<unknown>("readonly", (store) => store.get(DB_KEY));
  if (file instanceof File) return file;
  return file instanceof Blob ? new File([file], "simulation.csv") : null;
}
