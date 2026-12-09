import { useEffect, useState } from "react";
import { useLatestMessage } from "../../lib/useDataStore";
import { DIAG_MSG_IDS } from "../../services/TelemetryHandler";
import { webSocketService } from "../../services/WebSocketService";
import { useSimulation } from "../../lib/simulator";
import { isFresh, useNow, useReceivedAt } from "./liveHooks";

export type Tone = "good" | "warning" | "danger" | "neutral" | "simulated";

export const TONE_DOT: Record<Tone, string> = {
  good: "bg-emerald-500",
  warning: "bg-amber-500",
  danger: "bg-rose-500",
  neutral: "bg-sidebarfg/50",
  simulated: "bg-sky-400",
};

export interface LinkState {
  label: string;
  tone: Tone;
  carLinked: boolean;
  received: number | null;
  missing: number | null;
  rttMs: number | null;
}

/** The radio link as this page sees it, from the base station's 1 Hz stats and pings. */
export function useLinkState(): LinkState {
  const now = useNow(1000);
  const [wsConnected, setWsConnected] = useState(() => webSocketService.isConnected());
  useEffect(() => {
    const id = setInterval(() => setWsConnected(webSocketService.isConnected()), 1000);
    return () => clearInterval(id);
  }, []);

  const simulating = useSimulation().status !== "off";
  const stats = useLatestMessage(DIAG_MSG_IDS.SYSTEM_STATS);
  const ping = useLatestMessage(DIAG_MSG_IDS.LINK_PING);
  const statsFresh = isFresh(useReceivedAt(stats), now);
  const pingFresh = isFresh(useReceivedAt(ping), now);

  const received = statsFresh ? (stats?.data.received?.sensorReading ?? null) : null;
  const missing = statsFresh ? (stats?.data.missing?.sensorReading ?? null) : null;
  const rttMs = pingFresh ? (ping?.data.rtt_ms?.sensorReading ?? null) : null;
  // An idle car only sends a heartbeat every few seconds, so prefer the base's car_alive.
  const carAlive = stats?.data.car_alive?.sensorReading;
  const carLinked = statsFresh && (carAlive !== undefined ? carAlive === 1 : (received ?? 0) > 0);

  const base = { received, missing, rttMs, carLinked };
  if (simulating) return { ...base, carLinked: true, label: "Simulated", tone: "simulated" };
  if (!wsConnected) return { ...base, label: "No base station", tone: "danger" };
  if (!statsFresh) return { ...base, label: "Waiting for data", tone: "warning" };
  if (!carLinked) return { ...base, label: "No car signal", tone: "danger" };
  // Same thresholds as the Comms page's link health panel.
  if ((missing ?? 0) > 0 || (rttMs !== null && (rttMs < 0 || rttMs > 20))) {
    return { ...base, label: "Degraded", tone: "warning" };
  }
  return { ...base, label: "Connected", tone: "good" };
}

export function formatRtt(rttMs: number | null): string {
  if (rttMs === null) return "—";
  if (rttMs < 0) return "Timeout";
  return `${rttMs.toFixed(rttMs < 10 ? 1 : 0)} ms`;
}
