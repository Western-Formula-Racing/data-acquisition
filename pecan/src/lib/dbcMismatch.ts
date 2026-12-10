import type { TelemetrySample } from "./DataStore";
import type { DbcMessageRef } from "../utils/canProcessor";

export interface UnknownMessage {
  msgID: string;
  /** The newest sample's time, by the car's clock. */
  lastSeenMs: number;
}

export interface MissingMessage {
  msgID: string;
  messageName: string;
  sender: string;
}

/** Messages the decoder couldn't find in the DBC get this name and no signals. */
const UNKNOWN_PREFIX = "Unknown_CAN_";
/** What a DBC puts as the sender when it doesn't name one. */
const NO_SENDER = "Vector__XXX";

/** PECAN's own rows (`__car_link__` and the like) aren't CAN, and don't count either way. */
const isCan = (msgID: string) => !msgID.startsWith("__");

function newestTimestamp(latest: ReadonlyMap<string, TelemetrySample>): number {
  let newest = -Infinity;
  for (const [msgID, sample] of latest) if (isCan(msgID)) newest = Math.max(newest, sample.timestamp);
  return newest;
}

/**
 * Message IDs arriving that the loaded DBC doesn't have, newest first. Only ones seen within
 * `recentMs` of the newest message count, so the list empties once the DBC matches, or the
 * message stops.
 */
export function findUnknownMessages(latest: ReadonlyMap<string, TelemetrySample>, recentMs = 60_000): UnknownMessage[] {
  const newest = newestTimestamp(latest);
  const unknown: UnknownMessage[] = [];
  for (const [msgID, sample] of latest) {
    if (!isCan(msgID) || !sample.messageName?.startsWith(UNKNOWN_PREFIX)) continue;
    if (newest - sample.timestamp > recentMs) continue;
    unknown.push({ msgID, lastSeenMs: sample.timestamp });
  }
  return unknown.sort((a, b) => b.lastSeenMs - a.lastSeenMs || a.msgID.localeCompare(b.msgID));
}

/**
 * Messages the DBC has that haven't arrived once, by sender, then ID. A whole node being quiet
 * is normal (charger unplugged, inverter off), so a message only counts when something else
 * from its sender arrived within `recentMs`. Ones the DBC marks as sent on request (cycle time
 * 0) don't count. Nothing counts until PECAN has been listening for `recentMs`, since
 * slow messages may not have come round yet.
 */
export function findMissingMessages(
  dbc: readonly DbcMessageRef[],
  latest: ReadonlyMap<string, TelemetrySample>,
  listeningSinceMs: number | null,
  recentMs = 60_000,
): MissingMessage[] {
  const newest = newestTimestamp(latest);
  if (listeningSinceMs === null || !(newest - listeningSinceMs >= recentMs)) return [];

  const activeSenders = new Set<string>();
  for (const message of dbc) {
    const sample = latest.get(message.msgID);
    if (sample && newest - sample.timestamp <= recentMs) activeSenders.add(message.sender);
  }

  return dbc
    .filter(
      (m) =>
        m.sender !== NO_SENDER &&
        m.cycleTimeMs !== 0 &&
        activeSenders.has(m.sender) &&
        !latest.has(m.msgID),
    )
    .map(({ msgID, messageName, sender }) => ({ msgID, messageName, sender }))
    .sort((a, b) => a.sender.localeCompare(b.sender) || parseInt(a.msgID, 16) - parseInt(b.msgID, 16));
}
