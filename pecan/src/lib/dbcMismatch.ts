import type { TelemetrySample } from "./DataStore";

export interface UnknownMessage {
  msgID: string;
  /** The newest sample's time, by the car's clock. */
  lastSeenMs: number;
}

/** Messages the decoder couldn't find in the DBC get this name and no signals. */
const UNKNOWN_PREFIX = "Unknown_CAN_";

/**
 * Message IDs arriving that the loaded DBC doesn't have, newest first. Only ones seen within
 * `recentMs` of the newest message count, so the list empties once the DBC matches, or the
 * message stops. PECAN's own rows (`__car_link__` and the like) aren't CAN and don't count.
 */
export function findUnknownMessages(latest: ReadonlyMap<string, TelemetrySample>, recentMs = 60_000): UnknownMessage[] {
  let newest = -Infinity;
  for (const sample of latest.values()) newest = Math.max(newest, sample.timestamp);
  const unknown: UnknownMessage[] = [];
  for (const [msgID, sample] of latest) {
    if (msgID.startsWith("__") || !sample.messageName?.startsWith(UNKNOWN_PREFIX)) continue;
    if (newest - sample.timestamp > recentMs) continue;
    unknown.push({ msgID, lastSeenMs: sample.timestamp });
  }
  return unknown.sort((a, b) => b.lastSeenMs - a.lastSeenMs || a.msgID.localeCompare(b.msgID));
}
