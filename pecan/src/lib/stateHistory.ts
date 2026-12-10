import { useSyncExternalStore } from "react";
import { dataStore } from "./DataStore";

export type LaneSignal = { msgID: string; signalName: string };

/** Car states drawn as coloured bands under the timeline. */
export const STATE_LANES: Array<{ label: string; title: string; candidates: LaneSignal[] }> = [
  { label: "VCU", title: "VCU state", candidates: [{ msgID: "0x7D2", signalName: "State" }] },
  {
    label: "BMS",
    title: "BMS state",
    // The team DBC moved it to 0x425; older DBCs have it in 0x420.
    candidates: [
      { msgID: "0x425", signalName: "BMS_State" },
      { msgID: "0x420", signalName: "PackStatus" },
    ],
  },
];

/** From `timestamp` on, the signal read `value`. */
export interface StateChange {
  timestamp: number;
  value: number;
}

/** Enough for hours of a state that changes every second. */
const MAX_CHANGES = 20_000;

interface Track {
  msgID: string;
  signalName: string;
  changes: StateChange[];
  /** The newest sample looked at, so each update only reads what's new. */
  lastTs: number;
}

const tracks = new Map<string, Track>();
const listeners = new Set<() => void>();
let unsubscribe: (() => void) | null = null;

const keyOf = (msgID: string, signalName: string) => `${msgID}\u0000${signalName}`;
const EMPTY: StateChange[] = [];

/**
 * Adds what's new in `samples` (oldest first) to `changes`, keeping only changes of value.
 * Returns the same array if nothing changed, so React can skip the render.
 */
export function appendChanges(
  changes: StateChange[],
  samples: ReadonlyArray<{ timestamp: number; value: number | undefined }>,
  afterTs: number,
  maxChanges = MAX_CHANGES,
): StateChange[] {
  let out = changes;
  for (const { timestamp, value } of samples) {
    if (timestamp <= afterTs || value === undefined || !Number.isFinite(value)) continue;
    const last = out[out.length - 1];
    if (last && (last.value === value || timestamp < last.timestamp)) continue;
    if (out === changes) out = [...changes];
    out.push({ timestamp, value });
  }
  if (out.length > maxChanges) out = out.slice(out.length - maxChanges);
  return out;
}

function readNew(track: Track): boolean {
  const newest = dataStore.getLatest(track.msgID, "live")?.timestamp;
  if (newest === undefined || newest <= track.lastTs) return false;
  const since = Number.isFinite(track.lastTs) ? newest - track.lastTs : dataStore.getRetentionWindow();
  const samples = dataStore
    .getHistoryAt(track.msgID, since, newest, "live")
    .map((s) => ({ timestamp: s.timestamp, value: s.data[track.signalName]?.sensorReading }));
  const next = appendChanges(track.changes, samples, track.lastTs);
  track.lastTs = newest;
  if (next === track.changes) return false;
  track.changes = next;
  return true;
}

function onStoreUpdate(msgID?: string) {
  let changed = false;
  if (msgID === undefined && dataStore.getStats("live").totalSamples === 0) {
    // Live data was cleared, e.g. a simulation started: the old states no longer apply.
    for (const track of tracks.values()) {
      if (track.changes.length > 0) changed = true;
      track.changes = EMPTY;
      track.lastTs = -Infinity;
    }
  } else {
    for (const track of tracks.values()) {
      if (msgID === undefined || track.msgID === msgID) changed = readNew(track) || changed;
    }
  }
  if (changed) listeners.forEach((listener) => listener());
}

/**
 * Keeps every change of the state lanes' signals for the whole live session. The hot
 * buffer only holds the last few minutes, but the timeline reaches back as far as the
 * cold store does, and its lanes read "no data" for anything older. Changes are tiny.
 * Called once at startup, so recording doesn't wait for the Dashboard to open.
 */
export function startStateHistory(lanes = STATE_LANES): void {
  for (const lane of lanes) {
    for (const { msgID, signalName } of lane.candidates) {
      const key = keyOf(msgID, signalName);
      if (tracks.has(key)) continue;
      const track: Track = { msgID, signalName, changes: EMPTY, lastTs: -Infinity };
      tracks.set(key, track);
      readNew(track);
    }
  }
  unsubscribe ??= dataStore.subscribe(onStoreUpdate);
}

export function getStateChanges(msgID: string, signalName: string): StateChange[] {
  return tracks.get(keyOf(msgID, signalName))?.changes ?? EMPTY;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A lane signal's changes this live session, oldest first. */
export function useStateChanges(signal: LaneSignal | null): StateChange[] {
  return useSyncExternalStore(subscribe, () => (signal ? getStateChanges(signal.msgID, signal.signalName) : EMPTY));
}
