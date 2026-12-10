import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { dataStore } from "../lib/DataStore";
import type { ReplayDecodeMetadata, ReplayFrame, ReplayPlotsMetadata, ReplayTimelineMetadata } from "../types/replay";
import { createCanProcessor, setActiveDbcText } from "../utils/canProcessor";
import { liveCollectionStart } from "../lib/timelineBounds";
import { startStateHistory } from "../lib/stateHistory";

export type TimelineMode = "live" | "paused";
export type TimelineSource = "live" | "replay";

export interface TimelineCheckpoint {
  id: string;
  label: string;
  timeMs: number;
}

interface TimelineContextValue {
  source: TimelineSource;
  mode: TimelineMode;
  selectedTimeMs: number;
  windowMs: number;
  collectionStartMs: number | null;
  collectionEndMs: number | null;
  latestLiveDataMs: number | null;
  checkpoints: TimelineCheckpoint[];
  replaySession: {
    fileName: string;
    frameCount: number;
    loadedAtMs: number;
    startTimeMs: number;
    endTimeMs: number;
    frames: ReplayFrame[];
    plots?: ReplayPlotsMetadata;
  } | null;
  /** True while a cold-store prefetch is in flight for the current scrub position. */
  isColdLoading: boolean;
  /** Warning message when cold storage is approaching its 1 h limit. */
  coldWarning: string | null;
  dismissColdWarning: () => void;
  setWindowMs: (windowMs: number) => void;
  /** Moves the cursor there and pauses. */
  seek: (timeMs: number) => void;
  goLive: () => void;
  /** True while the cursor moves forward from a paused point. Catching up with live data goes live. */
  playing: boolean;
  playbackSpeed: number;
  play: () => void;
  pause: () => void;
  setPlaybackSpeed: (speed: number) => void;
  loadReplayFrames: (
    frames: ReplayFrame[],
    fileName: string,
    timelineMeta?: ReplayTimelineMetadata,
    plotsMeta?: ReplayPlotsMetadata,
    decodeMeta?: ReplayDecodeMetadata
  ) => Promise<void>;
  clearReplaySession: () => void;
  addCheckpoint: (label?: string) => void;
  deleteCheckpoint: (id: string) => void;
  clearCheckpoints: () => void;
  jumpToCheckpoint: (id: string) => void;
}

const LIVE_CHECKPOINTS_STORAGE_KEY = "pecan:timeline:checkpoints";
const REPLAY_CHECKPOINTS_STORAGE_KEY = "pecan:timeline:replay:checkpoints";
const DEFAULT_WINDOW_MS = 30000;
const PLAYBACK_TICK_MS = 100;
const MAX_PLAYBACK_SPEED = 16;

const TimelineContext = createContext<TimelineContextValue | null>(null);
const TimelineCursorContext = createContext<{ mode: TimelineMode; selectedTimeMs: number } | null>(null);

const BOUNDS_UPDATE_THROTTLE_MS = 100; // 10 Hz cap for timeline bounds updates during live stream

function clampTime(value: number, min: number | null, max: number | null): number {
  if (min === null || max === null) return value;
  return Math.max(min, Math.min(max, value));
}

function checkpointsStorageKeyForSource(source: TimelineSource): string {
  return source === "replay"
    ? REPLAY_CHECKPOINTS_STORAGE_KEY
    : LIVE_CHECKPOINTS_STORAGE_KEY;
}

function formatReplayCanId(canId: number, isExtended: boolean): string {
  const normalizedId = canId >>> 0;
  const rawCanId = normalizedId > 0x7ff ? normalizedId & ~0x80000000 : normalizedId;
  const width = isExtended || rawCanId > 0x7ff ? 8 : 3;
  return `0x${rawCanId.toString(16).toUpperCase().padStart(width, "0")}`;
}

function dataHexToRawData(dataHex: string): string {
  const normalized = dataHex.replace(/\s+/g, "").toUpperCase();
  if (!normalized) return "";

  const bytes = normalized.match(/.{1,2}/g);
  return bytes ? bytes.join(" ") : "";
}

function dataHexToBytes(dataHex: string): number[] {
  const normalized = dataHex.replace(/\s+/g, "").toUpperCase();
  const bytePairs = normalized.match(/.{1,2}/g) ?? [];
  return bytePairs
    .map((pair) => Number.parseInt(pair, 16))
    .filter((value) => Number.isFinite(value));
}

function parseLocalTimeToEpochMs(localTime?: string): number | null {
  if (!localTime) {
    return null;
  }

  const parsed = Date.parse(localTime);
  return Number.isFinite(parsed) ? parsed : null;
}

function loadCheckpoints(storageKey: string): TimelineCheckpoint[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => ({
        id: String(item.id ?? ""),
        label: String(item.label ?? "Checkpoint"),
        timeMs: Number(item.timeMs ?? 0),
      }))
      .filter((item) => item.id && Number.isFinite(item.timeMs));
  } catch {
    return [];
  }
}

export function TimelineProvider({ children }: { children: ReactNode }) {
  // Record state changes from the start, not from when the Dashboard first opens.
  useEffect(() => startStateHistory(), []);
  const skipNextCheckpointHydrationRef = useRef(false);
  const [source, setSource] = useState<TimelineSource>("live");
  const [mode, setMode] = useState<TimelineMode>("live");
  const [selectedTimeMs, setSelectedTimeMs] = useState<number>(() => Date.now());
  const [windowMs, setWindowMsState] = useState<number>(DEFAULT_WINDOW_MS);
  const [checkpoints, setCheckpoints] = useState<TimelineCheckpoint[]>(() =>
    loadCheckpoints(LIVE_CHECKPOINTS_STORAGE_KEY)
  );
  const [collectionStartMs, setCollectionStartMs] = useState<number | null>(null);
  const [collectionEndMs, setCollectionEndMs] = useState<number | null>(null);
  const [latestLiveDataMs, setLatestLiveDataMs] = useState<number | null>(null);
  const [replaySession, setReplaySession] = useState<TimelineContextValue["replaySession"]>(null);
  const [playing, setPlaying] = useState(false);
  const [playbackSpeed, setPlaybackSpeedState] = useState(1);
  // Read by the playback timer, so it needn't restart whenever these change.
  const selectedTimeRef = useRef(selectedTimeMs);
  const collectionEndRef = useRef(collectionEndMs);
  useEffect(() => {
    selectedTimeRef.current = selectedTimeMs;
    collectionEndRef.current = collectionEndMs;
  }, [selectedTimeMs, collectionEndMs]);

  // Cold store state
  const [isColdLoading, setIsColdLoading] = useState(false);
  const [coldWarning, setColdWarning] = useState<string | null>(null);

  // Subscribe to cold-store state changes (loading, warnings).
  useEffect(() => {
    const unsubscribe = dataStore.subscribeColdState(() => {
      setIsColdLoading(dataStore.isColdCacheLoading());
      const warning = dataStore.consumeColdWarning();
      if (warning) setColdWarning(warning);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    dataStore.setActiveSource(source);
  }, [source]);

  useEffect(() => {
    if (source !== "live") {
      return;
    }

    const updateBounds = () => {
      // Guard against stale closure: if the dataStore has already been switched to
      // replay (e.g. by loadReplayFrames before React re-renders), skip the bounds
      // update entirely so we don't overwrite the replay collection window with the
      // live-data timestamps.
      if (dataStore.getActiveSource() !== "live") {
        return;
      }

      const stats      = dataStore.getStats("live");
      const coldExtent = dataStore.getColdExtent();

      setLatestLiveDataMs(stats.newestSample);

      if (mode === "live") {
        // Extend collection start to include cold-store history.
        const extendedStart = liveCollectionStart(
          stats.oldestSample,
          stats.newestSample,
          dataStore.getRetentionWindow(),
          coldExtent?.startMs ?? null,
        );

        setCollectionStartMs(extendedStart);
        setCollectionEndMs(stats.newestSample);

        if (stats.newestSample !== null) {
          setSelectedTimeMs(stats.newestSample);
        } else if (extendedStart === null) {
          // Store was fully cleared — reset cursor to now so stale timestamps don't linger.
          setSelectedTimeMs(Date.now());
        }
      }
    };

    updateBounds();

    let lastUpdateMs = Date.now();
    let trailingTimer: ReturnType<typeof setTimeout> | null = null;

    const throttledUpdateBounds = () => {
      const now = Date.now();
      const elapsed = now - lastUpdateMs;
      if (elapsed >= BOUNDS_UPDATE_THROTTLE_MS) {
        if (trailingTimer !== null) {
          clearTimeout(trailingTimer);
          trailingTimer = null;
        }
        lastUpdateMs = now;
        updateBounds();
      } else if (trailingTimer === null) {
        trailingTimer = setTimeout(() => {
          trailingTimer = null;
          lastUpdateMs = Date.now();
          updateBounds();
        }, BOUNDS_UPDATE_THROTTLE_MS - elapsed);
      }
    };

    const unsubscribe = dataStore.subscribe(throttledUpdateBounds);
    return () => {
      unsubscribe();
      if (trailingTimer !== null) {
        clearTimeout(trailingTimer);
      }
    };
  }, [mode, source]);

  // Keep the cursor tracking wall time in live mode regardless of data flow.
  useEffect(() => {
    if (source !== "live" || mode !== "live") return;
    const id = setInterval(() => setSelectedTimeMs(Date.now()), 500);
    return () => clearInterval(id);
  }, [source, mode]);

  useEffect(() => {
    if (skipNextCheckpointHydrationRef.current) {
      skipNextCheckpointHydrationRef.current = false;
      return;
    }

    const storageKey = checkpointsStorageKeyForSource(source);
    setCheckpoints(loadCheckpoints(storageKey));
  }, [source]);

  useEffect(() => {
    const storageKey = checkpointsStorageKeyForSource(source);
    localStorage.setItem(storageKey, JSON.stringify(checkpoints));
  }, [checkpoints, source]);

  const setWindowMs = useCallback((value: number) => {
    // Hard cap at 120 s — plot window beyond this exhausts the warm cache budget.
    const clamped = Math.max(1000, Math.min(120_000, value));
    setWindowMsState(clamped);
  }, []);

  /** Pulls history from the cold store when `timeMs` is older than what's in memory. */
  const loadAround = useCallback(
    (timeMs: number, aheadMs: number) => {
      if (source !== "live") return;
      const hotOldest = dataStore.getStats("live").oldestSample;
      if (hotOldest !== null && timeMs < hotOldest) {
        // Slightly wider than windowMs so small moves don't trigger another load.
        const pad = windowMs * 0.2;
        const fetchStart = Math.max(collectionStartMs ?? timeMs, timeMs - windowMs - pad);
        dataStore.prefetchWarmCache(fetchStart, timeMs + aheadMs).catch(console.warn);
      } else {
        // Back in hot territory — drop the warm cache to free memory.
        dataStore.clearWarmCache();
      }
    },
    [collectionStartMs, source, windowMs]
  );

  const seek = useCallback(
    (timeMs: number) => {
      const clamped = clampTime(timeMs, collectionStartMs, collectionEndMs);
      setSelectedTimeMs(clamped);
      setMode("paused");
      setPlaying(false);
      loadAround(clamped, windowMs * 0.2);
    },
    [collectionStartMs, collectionEndMs, loadAround, windowMs]
  );

  const goLive = useCallback(() => {
    setPlaying(false);
    setReplaySession(null);
    dataStore.setActiveSource("live");
    setSource("live");
    setMode("live");
    const stats = dataStore.getStats("live");
    setLatestLiveDataMs(stats.newestSample);
    setCollectionStartMs(liveCollectionStart(stats.oldestSample, stats.newestSample, dataStore.getRetentionWindow()));
    setCollectionEndMs(stats.newestSample);
    if (stats.newestSample !== null) {
      setSelectedTimeMs(stats.newestSample);
    }
  }, []);

  const clearReplaySession = useCallback(() => {
    setPlaying(false);
    setReplaySession(null);
    dataStore.clear("replay");
    dataStore.setActiveSource("live");
    setSource("live");
    setMode("live");
    const stats = dataStore.getStats("live");
    setLatestLiveDataMs(stats.newestSample);
    setCollectionStartMs(liveCollectionStart(stats.oldestSample, stats.newestSample, dataStore.getRetentionWindow()));
    setCollectionEndMs(stats.newestSample);
    if (stats.newestSample !== null) {
      setSelectedTimeMs(stats.newestSample);
    }
  }, []);

  const loadReplayFrames = useCallback(async (
    frames: ReplayFrame[],
    fileName: string,
    timelineMeta?: ReplayTimelineMetadata,
    plotsMeta?: ReplayPlotsMetadata,
    decodeMeta?: ReplayDecodeMetadata
  ) => {
    if (!Array.isArray(frames) || frames.length === 0) {
      return;
    }

    const sorted = [...frames].sort((a, b) => a.tRelMs - b.tRelMs);
    const firstFrame = sorted[0];
    const firstRelMs = firstFrame?.tRelMs ?? 0;
    const baseEpochMs =
      sorted.find((frame) => typeof frame.tEpochMs === "number")?.tEpochMs ??
      parseLocalTimeToEpochMs(sorted.find((frame) => typeof frame.tLocalTime === "string")?.tLocalTime) ??
      (Date.now() - firstRelMs);

    let previousNormalizedTimestamp: number | null = null;
    const normalizedFrames = sorted.map((frame) => {
      const localEpochMs = parseLocalTimeToEpochMs(frame.tLocalTime);
      const relBasedTimestamp = baseEpochMs + frame.tRelMs;
      const rawTimestamp =
        typeof frame.tEpochMs === "number"
          ? frame.tEpochMs
          : (localEpochMs ?? relBasedTimestamp);

      const monotonicTimestamp = previousNormalizedTimestamp === null
        ? rawTimestamp
        : Math.max(rawTimestamp, previousNormalizedTimestamp, relBasedTimestamp);
      const normalizedTimestamp = monotonicTimestamp;
      previousNormalizedTimestamp = normalizedTimestamp;

      return {
        ...frame,
        tEpochMs: normalizedTimestamp,
      };
    });

    const normalizedStartEpochMs = normalizedFrames[0].tEpochMs ?? Date.now();
    const reBasedFrames = normalizedFrames.map((frame) => {
      const timestamp = frame.tEpochMs ?? normalizedStartEpochMs;
      return {
        ...frame,
        tEpochMs: timestamp,
        tRelMs: Math.max(0, timestamp - normalizedStartEpochMs),
      };
    });

    const retainedFrames = reBasedFrames;
    const endTimeMs = retainedFrames[retainedFrames.length - 1].tEpochMs ?? normalizedStartEpochMs;

    if (retainedFrames.length === 0) {
      return;
    }

    const retainedStartTimeMs = retainedFrames[0].tEpochMs ?? normalizedStartEpochMs;
    const replayWindowMs =
      typeof timelineMeta?.windowMs === "number"
        ? Math.max(1000, Math.min(60 * 60 * 1000, timelineMeta.windowMs))
        : windowMs;

    const importedCheckpoints: TimelineCheckpoint[] = (timelineMeta?.checkpoints ?? [])
      .map((checkpoint, index) => {
        const absoluteTimeMs = normalizedStartEpochMs + checkpoint.tRelMs;
        return {
          id: checkpoint.id?.trim() || `replay-${index}-${Math.round(absoluteTimeMs)}`,
          label: checkpoint.label?.trim() || `Checkpoint ${index + 1}`,
          timeMs: absoluteTimeMs,
        };
      })
      .filter((checkpoint) => checkpoint.timeMs >= retainedStartTimeMs && checkpoint.timeMs <= endTimeMs)
      .sort((a, b) => a.timeMs - b.timeMs);

    const importedCursorMs =
      typeof timelineMeta?.lastCursorMs === "number"
        ? clampTime(normalizedStartEpochMs + timelineMeta.lastCursorMs, retainedStartTimeMs, endTimeMs)
        : endTimeMs;

    const embeddedDbc = decodeMeta?.dbcEmbedded;
    if (embeddedDbc?.format === "dbc" && embeddedDbc.content) {
      setActiveDbcText(embeddedDbc.content);
    }

    const processor = await createCanProcessor().catch((error) => {
      console.warn("[Timeline] Failed to initialize CAN decoder for replay import:", error);
      return null;
    });

    // Switch to replay source BEFORE ingesting frames so that any notifyAll()
    // calls fired during ingestion are deflected by the updateBounds guard above.
    // Without this, the stale live subscriber would overwrite collectionStart/End
    // with live-data timestamps before React has a chance to re-render.
    dataStore.setActiveSource("replay");
    dataStore.clear("replay");
    dataStore.ingestMessagesBatch(
      retainedFrames.map((frame) => {
        const timestamp = frame.tEpochMs ?? retainedStartTimeMs;
        const msgID = formatReplayCanId(frame.canId, frame.isExtended);
        const rawBytes = dataHexToBytes(frame.dataHex);
        const decoded = processor?.decode(frame.canId, rawBytes, timestamp) ?? null;

        return {
          msgID,
          messageName: decoded?.messageName ?? `CAN_${msgID}`,
          data: decoded?.signals ?? {},
          rawData: dataHexToRawData(frame.dataHex),
          direction: frame.direction,
          timestamp,
          preserveTimestamp: true,
          source: "replay" as const,
        };
      })
    );

    try {
      localStorage.setItem(REPLAY_CHECKPOINTS_STORAGE_KEY, JSON.stringify(importedCheckpoints));
    } catch {
      // ignore localStorage write failures for checkpoint persistence
    }

    skipNextCheckpointHydrationRef.current = true;

    setReplaySession({
      fileName,
      frameCount: retainedFrames.length,
      loadedAtMs: Date.now(),
      startTimeMs: retainedStartTimeMs,
      endTimeMs,
      frames: retainedFrames,
      plots: plotsMeta,
    });

    setSource("replay");
    setMode("paused");
    setPlaying(false);
    setWindowMsState(replayWindowMs);
    setCheckpoints(importedCheckpoints);
    setLatestLiveDataMs(null);
    setCollectionStartMs(retainedStartTimeMs);
    setCollectionEndMs(endTimeMs);
    setSelectedTimeMs(importedCursorMs);
  }, [windowMs]);

  const play = useCallback(() => {
    if (mode === "live") return;
    // From the end of a replay, start again.
    if (source === "replay" && collectionStartMs !== null && collectionEndMs !== null
        && selectedTimeRef.current >= collectionEndMs) {
      setSelectedTimeMs(collectionStartMs);
    }
    setPlaying(true);
  }, [mode, source, collectionStartMs, collectionEndMs]);

  const pause = useCallback(() => setPlaying(false), []);

  const setPlaybackSpeed = useCallback((speed: number) => {
    if (speed > 0 && speed <= MAX_PLAYBACK_SPEED) setPlaybackSpeedState(speed);
  }, []);

  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    const id = setInterval(() => {
      const now = performance.now();
      const next = selectedTimeRef.current + (now - last) * playbackSpeed;
      last = now;

      if (source === "live") {
        const { newestSample, oldestSample } = dataStore.getStats("live");
        if (newestSample === null || next >= newestSample) {
          goLive();
          return;
        }
        // Keep the slider's right end at the newest data while playing towards it.
        setCollectionEndMs((end) => (end === null || newestSample > end ? newestSample : end));
        if (oldestSample !== null && next < oldestSample) loadAround(next, windowMs);
      } else {
        const end = collectionEndRef.current;
        if (end !== null && next >= end) {
          selectedTimeRef.current = end;
          setSelectedTimeMs(end);
          setPlaying(false);
          return;
        }
      }

      selectedTimeRef.current = next;
      setSelectedTimeMs(next);
    }, PLAYBACK_TICK_MS);
    return () => clearInterval(id);
  }, [playing, playbackSpeed, source, goLive, loadAround, windowMs]);

  const addCheckpoint = useCallback(
    (label?: string) => {
      const now = collectionEndMs ?? Date.now();
      const checkpointTime = clampTime(selectedTimeMs, collectionStartMs, collectionEndMs) || now;
      setCheckpoints((prev) => {
        const nextIndex = prev.length + 1;
        const checkpoint: TimelineCheckpoint = {
          id: `${checkpointTime}-${Math.random().toString(36).slice(2, 8)}`,
          label: label?.trim() ? label.trim() : `Checkpoint ${nextIndex}`,
          timeMs: checkpointTime,
        };
        return [...prev, checkpoint].sort((a, b) => a.timeMs - b.timeMs);
      });
    },
    [collectionEndMs, collectionStartMs, selectedTimeMs]
  );

  const deleteCheckpoint = useCallback((id: string) => {
    setCheckpoints((prev) => prev.filter((checkpoint) => checkpoint.id !== id));
  }, []);

  const clearCheckpoints = useCallback(() => {
    setCheckpoints([]);
  }, []);

  const jumpToCheckpoint = useCallback(
    (id: string) => {
      const target = checkpoints.find((checkpoint) => checkpoint.id === id);
      if (!target) return;
      seek(target.timeMs);
    },
    [checkpoints, seek]
  );

  const dismissColdWarning = useCallback(() => setColdWarning(null), []);

  const value = useMemo<TimelineContextValue>(
    () => ({
      source,
      mode,
      selectedTimeMs,
      windowMs,
      collectionStartMs,
      collectionEndMs,
      latestLiveDataMs,
      checkpoints,
      replaySession,
      isColdLoading,
      coldWarning,
      dismissColdWarning,
      setWindowMs,
      seek,
      goLive,
      playing,
      playbackSpeed,
      play,
      pause,
      setPlaybackSpeed,
      loadReplayFrames,
      clearReplaySession,
      addCheckpoint,
      deleteCheckpoint,
      clearCheckpoints,
      jumpToCheckpoint,
    }),
    [
      source,
      mode,
      selectedTimeMs,
      windowMs,
      collectionStartMs,
      collectionEndMs,
      latestLiveDataMs,
      checkpoints,
      replaySession,
      isColdLoading,
      coldWarning,
      dismissColdWarning,
      setWindowMs,
      seek,
      goLive,
      playing,
      playbackSpeed,
      play,
      pause,
      setPlaybackSpeed,
      loadReplayFrames,
      clearReplaySession,
      addCheckpoint,
      deleteCheckpoint,
      clearCheckpoints,
      jumpToCheckpoint,
    ]
  );

  // Stabilize the cursor context in live mode: readLatest/readHistory ignore cursorMs
  // when mode === "live", so keeping selectedTimeMs fixed at 0 in live mode prevents
  // every useTimelineCursor() consumer from re-rendering and tearing down subscriptions
  // on every timeline tick.
  const cursorSelectedTimeMs = mode === "paused" ? selectedTimeMs : 0;
  const cursorValue = useMemo(
    () => ({ mode, selectedTimeMs: cursorSelectedTimeMs }),
    [mode, cursorSelectedTimeMs]
  );

  return (
    <TimelineContext.Provider value={value}>
      <TimelineCursorContext.Provider value={cursorValue}>
        {children}
      </TimelineCursorContext.Provider>
    </TimelineContext.Provider>
  );
}

export function useTimeline(): TimelineContextValue {
  const context = useContext(TimelineContext);
  if (!context) {
    throw new Error("useTimeline must be used inside TimelineProvider");
  }
  return context;
}

/**
 * Lightweight, non-throwing accessor for just the scrub cursor (mode + time).
 * Used by the shared DataStore hooks so any panel follows the timeline without
 * requiring a provider in isolated test/render contexts (falls back to live).
 */
export function useTimelineCursor(): { mode: TimelineMode; selectedTimeMs: number } {
  const cursorContext = useContext(TimelineCursorContext);
  if (!cursorContext) {
    return { mode: "live", selectedTimeMs: 0 };
  }
  return cursorContext;
}
