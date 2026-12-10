import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ChevronDown, ChevronUp, Flag, FolderOpen, Pause, Play, Radio } from "lucide-react";
import { isViewerOnly } from "../lib/baseStation";
import { useTimeline } from "../context/TimelineContext";
import { dataStore, type TelemetrySample } from "../lib/DataStore";
import { coldStore } from "../lib/ColdStore";
import type { ReplayFrame, ReplayPlotLayout } from "../types/replay";
import { parseReplayFile, REPLAY_FRAME_HARD_CAP } from "../utils/replayParser";
import { serializePecanV2 } from "../utils/pecanSerializer";
import { getActiveDbcSignals, getActiveDbcText, getValueDefs, setActiveDbcText, usingCachedDBC, type DbcSignalRef } from "../utils/canProcessor";
import { useMessageHistory } from "../lib/useDataStore";
import { stateColor, stateColors } from "../lib/stateColors";
import { STATE_LANES, useStateChanges, type LaneSignal, type StateChange } from "../lib/stateHistory";
import ReplayImportClipModal from "./ReplayImportClipModal";

interface TimelineBarProps {
  plotLayouts?: ReplayPlotLayout[];
}

const TIMELINE_COLLAPSED_KEY = "pecan:timeline:collapsed";
const PLAYBACK_SPEEDS = [0.5, 1, 2, 4];

/** The first of a lane's signals that the loaded DBC has. */
function resolveLane(candidates: LaneSignal[], signals: DbcSignalRef[]): LaneSignal | null {
  return candidates.find((c) => signals.some((s) => s.msgID === c.msgID && s.signalName === c.signalName)) ?? null;
}

interface StateSegment {
  value: number;
  name: string;
  color: string;
  startMs: number;
  endMs: number;
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  const hh = d.getHours().toString().padStart(2, "0");
  const mm = d.getMinutes().toString().padStart(2, "0");
  const ss = d.getSeconds().toString().padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatClockPrecise(ts: number): string {
  const d = new Date(ts);
  const hh = d.getHours().toString().padStart(2, "0");
  const mm = d.getMinutes().toString().padStart(2, "0");
  const ss = d.getSeconds().toString().padStart(2, "0");
  const ms = d.getMilliseconds().toString().padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function formatLocalTimestamp(ts: number): string {
  const d = new Date(ts);
  const yy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  const tzOffsetMin = -d.getTimezoneOffset();
  const sign = tzOffsetMin >= 0 ? "+" : "-";
  const tzAbs = Math.abs(tzOffsetMin);
  const tzH = String(Math.floor(tzAbs / 60)).padStart(2, "0");
  const tzM = String(tzAbs % 60).padStart(2, "0");
  return `${yy}-${mm}-${dd}T${hh}:${mi}:${ss}.${ms}${sign}${tzH}:${tzM}`;
}

function formatLocalFilenameTimestamp(ts: number): string {
  const d = new Date(ts);
  const yy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${yy}-${mm}-${dd}_${hh}-${mi}-${ss}`;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function parseCanIdToNumber(msgID: string): number {
  const trimmed = msgID.trim().toLowerCase();
  if (trimmed.startsWith("0x")) {
    return Number.parseInt(trimmed.slice(2), 16);
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
}

function rawDataToHex(rawData: string): string {
  return rawData.replace(/\s+/g, "").toLowerCase();
}

function sampleToReplayFrame(sample: TelemetrySample, exportStartMs: number): ReplayFrame {
  const canId = parseCanIdToNumber(sample.msgID);
  const dataHex = rawDataToHex(sample.rawData);
  const dlc = sample.rawData.split(" ").filter(Boolean).length;

  return {
    tRelMs: Math.max(0, sample.timestamp - exportStartMs),
    tEpochMs: sample.timestamp,
    tLocalTime: formatLocalTimestamp(sample.timestamp),
    canId,
    isExtended: canId > 0x7ff,
    direction: sample.direction ?? "rx",
    dlc,
    dataHex,
    source: "timeline-export",
  };
}

interface StateBand {
  label: string;
  title: string;
  segments: StateSegment[];
}

/** How long a tap's readout stays up on a touch screen. */
const TOUCH_READOUT_MS = 4000;

/**
 * The car's states as coloured lanes under the timeline. Each change of state starts
 * a new block with a gap before it, and blocks wide enough show the state's name.
 * Pointing at a lane, or tapping it on a phone, shows what each lane was in then.
 */
function StateBands({ bands, startMs, durationMs }: { bands: StateBand[]; startMs: number; durationMs: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [widthPx, setWidthPx] = useState(0);
  const [pointerPct, setPointerPct] = useState<number | null>(null);
  const touchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const readoutRef = useRef<HTMLDivElement>(null);

  // Centre the readout on the pointer, but keep it inside the timeline (and the lane labels' gutter).
  useLayoutEffect(() => {
    const el = ref.current;
    const box = readoutRef.current;
    if (!el || !box || pointerPct === null) return;
    const x = (pointerPct / 100) * el.clientWidth;
    const left = Math.max(-36, Math.min(el.clientWidth - box.offsetWidth, x - box.offsetWidth / 2));
    box.style.left = `${left}px`;
  });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidthPx(el.clientWidth));
    ro.observe(el);
    setWidthPx(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  useEffect(() => () => {
    if (touchTimer.current) clearTimeout(touchTimer.current);
  }, []);

  const pctOf = (timeMs: number) => Math.max(0, Math.min(100, ((timeMs - startMs) / durationMs) * 100));

  const track = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    setPointerPct(Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100)));
    if (touchTimer.current) clearTimeout(touchTimer.current);
    if (e.pointerType !== "mouse") {
      touchTimer.current = setTimeout(() => setPointerPct(null), TOUCH_READOUT_MS);
    }
  };

  const pointerMs = pointerPct === null ? null : startMs + (pointerPct / 100) * durationMs;
  const readout =
    pointerMs === null
      ? []
      : bands.map((band) => ({
          band,
          seg: band.segments.find((seg) => seg.startMs <= pointerMs && pointerMs < seg.endMs) ?? null,
        }));

  return (
    <div
      ref={ref}
      className="relative mt-1 space-y-0.5 touch-pan-y select-none"
      onPointerDown={track}
      onPointerMove={track}
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse") setPointerPct(null);
      }}
    >
      {bands.map((band) => (
        <div key={band.label} className="relative h-3.5 rounded-sm bg-[var(--color-border-subtle)]">
          <span className="tl-muted absolute -left-9 top-0 w-8 text-right text-[10px] font-mono leading-[14px]">
            {band.label}
          </span>
          {band.segments.map((seg, i) => {
            const left = pctOf(seg.startMs);
            const width = Math.max(0.3, pctOf(seg.endMs) - left);
            const showName = (width / 100) * widthPx > seg.name.length * 5.5 + 8;
            return (
              <div
                key={seg.startMs}
                className={`absolute inset-y-0 overflow-hidden ${i > 0 ? "border-l-2 border-[var(--color-background)]" : ""}`}
                style={{ left: `${left}%`, width: `${width}%`, background: seg.color }}
              >
                {showName && (
                  <span className="block px-1 text-[9px] font-semibold leading-[14px] text-black/75 whitespace-nowrap">
                    {seg.name}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      ))}

      {pointerPct !== null && (
        <>
          <div
            className="absolute -top-0.5 -bottom-0.5 w-px bg-[var(--color-text-primary)] pointer-events-none"
            style={{ left: `${pointerPct}%` }}
          />
          <div
            ref={readoutRef}
            className="tl-menu absolute left-0 top-full mt-1 z-40 px-2 py-1.5 pointer-events-none whitespace-nowrap"
          >
            <div className="tl-muted text-[10px] font-mono">{formatClock(pointerMs!)}</div>
            {readout.map(({ band, seg }) => (
              <div key={band.label} className="tl-text flex items-center gap-1.5 text-[11px]">
                <span className="w-2 h-2 rounded-full shrink-0" style={{ background: seg?.color ?? "transparent" }} />
                <span className="font-semibold">{band.label}</span>
                {seg ? (
                  <>
                    <span>{seg.name}</span>
                    <span className="tl-muted">
                      {formatClock(seg.startMs)} for {formatDuration(seg.endMs - seg.startMs)}
                    </span>
                  </>
                ) : (
                  <span className="tl-muted">no data</span>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function TimelineBar({ plotLayouts = [] }: TimelineBarProps) {
  const {
    source,
    mode,
    selectedTimeMs,
    collectionStartMs,
    collectionEndMs,
    latestLiveDataMs,
    checkpoints,
    seek,
    goLive,
    loadReplayFrames,
    clearReplaySession,
    addCheckpoint,
    deleteCheckpoint,
    clearCheckpoints,
    jumpToCheckpoint,
    playing,
    playbackSpeed,
    play,
    pause,
    setPlaybackSpeed,
    replaySession,
    windowMs,
    isColdLoading,
    coldWarning,
    dismissColdWarning,
  } = useTimeline();
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(TIMELINE_COLLAPSED_KEY);
      // Expanded, this fills a phone's screen before any signals. Viewers came for those.
      return saved === null ? isViewerOnly() : saved === "true";
    } catch {
      return false;
    }
  });
  const [hoveredCheckpointId, setHoveredCheckpointId] = useState<string | null>(null);
  const [clipModeEnabled, setClipModeEnabled] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportStartMs, setExportStartMs] = useState<number | null>(null);
  const [exportEndMs, setExportEndMs] = useState<number | null>(null);
  const [isImportingReplay, setIsImportingReplay] = useState(false);
  const [pendingClipImport, setPendingClipImport] = useState<{
    frames: ReplayFrame[];
    fileName: string;
    timelineMeta?: Parameters<typeof loadReplayFrames>[2];
    plotsMeta?: Parameters<typeof loadReplayFrames>[3];
    decodeMeta?: Parameters<typeof loadReplayFrames>[4];
  } | null>(null);
  const replayFileInputRef = useRef<HTMLInputElement | null>(null);
  const configFileInputRef = useRef<HTMLInputElement | null>(null);

  // In-app replacement for native alert() on import — shown as a dismissible
  // notice strip below. Success/info auto-dismisses; errors stay until dismissed.
  const [importNotice, setImportNotice] = useState<
    { kind: "info" | "error"; message: string } | null
  >(null);
  useEffect(() => {
    if (importNotice?.kind !== "info") return;
    const timer = setTimeout(() => setImportNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [importNotice]);

  const handleImportConfigOnly = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const parseResult = await parseReplayFile(file);
      const meta = parseResult.sessionMeta;
      const layouts = meta?.plots?.layouts ?? [];
      const applied: string[] = [];

      if (layouts.length > 0) {
        const plotsForStorage = layouts
          .map((layout) => ({
            id: String(layout.id),
            signals: (layout.series ?? []).map((s) => ({
              msgID: s.msgId,
              signalName: s.signalName,
              messageName: `CAN_${s.msgId}`,
              unit: "",
            })),
          }))
          .filter((p) => p.signals.length > 0);
        if (plotsForStorage.length > 0) {
          localStorage.setItem("dash:plots", JSON.stringify(plotsForStorage));
          window.dispatchEvent(new CustomEvent("pecan:plots-imported", { detail: plotsForStorage }));
          applied.push(`${plotsForStorage.length} plot${plotsForStorage.length === 1 ? "" : "s"}`);
        }
      }

      const embedded = meta?.decode?.dbcEmbedded;
      if (embedded?.format === "dbc" && embedded.content) {
        setActiveDbcText(embedded.content);
        applied.push("DBC");
      }

      setImportNotice(
        applied.length > 0
          ? { kind: "info", message: `Config imported: ${applied.join(", ")}` }
          : { kind: "info", message: "No plot/DBC config found in file." }
      );
    } catch (err) {
      setImportNotice({ kind: "error", message: `Config import failed: ${err instanceof Error ? err.message : "unknown error"}` });
    } finally {
      event.target.value = "";
    }
  };
  const showColdStoreSupportHint = source === "live" && !dataStore.isColdStoreSupported();

  const hasData = collectionStartMs !== null && collectionEndMs !== null;
  const durationMs = hasData ? Math.max(0, collectionEndMs - collectionStartMs) : 0;
  const sliderMin = collectionStartMs ?? 0;
  const sliderMax = collectionEndMs ?? 0;
  const sliderValue = hasData
    ? (mode === "live" && source === "live"
        ? sliderMax
        : Math.max(sliderMin, Math.min(sliderMax, selectedTimeMs)))
    : 0;

  useEffect(() => {
    if (!hasData) {
      setExportStartMs(null);
      setExportEndMs(null);
      return;
    }

    if (!clipModeEnabled) {
      setExportStartMs(null);
      setExportEndMs(null);
      return;
    }

    setExportStartMs((prev) => {
      if (prev === null) return sliderMin;
      return Math.max(sliderMin, Math.min(sliderMax, prev));
    });

    setExportEndMs((prev) => {
      if (prev === null) return sliderMax;
      return Math.max(sliderMin, Math.min(sliderMax, prev));
    });
  }, [hasData, sliderMin, sliderMax, clipModeEnabled]);

  // The state bands cover the whole timeline, so they don't stop at the cursor (followCursor: false).
  const dbcSignals = getActiveDbcSignals();
  const laneSignals = useMemo(
    () => STATE_LANES.map((lane) => resolveLane(lane.candidates, dbcSignals)),
    [dbcSignals]
  );
  // Live, the lanes come from every state change this session, since the timeline can
  // reach back further than the samples kept in memory. A replay keeps all its samples.
  const lane0Live = useStateChanges(laneSignals[0]);
  const lane1Live = useStateChanges(laneSignals[1]);
  const lane0Replay = useMessageHistory(source === "replay" ? laneSignals[0]?.msgID ?? "" : "", undefined, { followCursor: false });
  const lane1Replay = useMessageHistory(source === "replay" ? laneSignals[1]?.msgID ?? "" : "", undefined, { followCursor: false });

  const stateBands = useMemo(() => {
    if (!hasData || durationMs <= 0) return [];
    const replayChanges = (history: TelemetrySample[], signal: LaneSignal | null): StateChange[] =>
      signal
        ? history.flatMap((sample) => {
            const value = sample.data[signal.signalName]?.sensorReading;
            return value === undefined ? [] : [{ timestamp: sample.timestamp, value }];
          })
        : [];
    const histories =
      source === "replay"
        ? [replayChanges(lane0Replay, laneSignals[0]), replayChanges(lane1Replay, laneSignals[1])]
        : [lane0Live, lane1Live];
    return STATE_LANES.flatMap((lane, laneIdx) => {
      const signal = laneSignals[laneIdx];
      if (!signal) return [];
      const names = getValueDefs(signal.signalName);
      const colors = stateColors(names);
      const segments: StateSegment[] = [];
      for (const sample of histories[laneIdx]) {
        const value = sample.value;
        const last = segments[segments.length - 1];
        if (last?.value === value) continue;
        if (last) last.endMs = sample.timestamp;
        const name = names?.[value] ?? String(value);
        segments.push({ value, name, color: stateColor(colors, value), startMs: sample.timestamp, endMs: sliderMax });
      }
      const visible = segments.filter((seg) => seg.endMs > sliderMin && seg.startMs < sliderMax);
      return visible.length > 0 ? [{ ...lane, segments: visible }] : [];
    });
  }, [source, lane0Live, lane1Live, lane0Replay, lane1Replay, laneSignals, hasData, durationMs, sliderMin, sliderMax]);

  const checkpointPercents = useMemo(() => {
    if (!hasData || durationMs <= 0) return [];
    return checkpoints.map((checkpoint) => {
      const relative = checkpoint.timeMs - (collectionStartMs ?? 0);
      const pct = Math.max(0, Math.min(100, (relative / durationMs) * 100));
      return { ...checkpoint, pct };
    });
  }, [checkpoints, collectionStartMs, durationMs, hasData]);

  const cursorCheckpointId = useMemo(() => {
    if (!hasData || checkpoints.length === 0) return null;
    const nearest = checkpoints.reduce<{ id: string; diff: number } | null>((acc, cp) => {
      const diff = Math.abs(cp.timeMs - sliderValue);
      if (!acc || diff < acc.diff) {
        return { id: cp.id, diff };
      }
      return acc;
    }, null);

    // Highlight only when cursor is effectively on a checkpoint (or very close).
    return nearest && nearest.diff <= 500 ? nearest.id : null;
  }, [checkpoints, hasData, sliderValue]);

  const activeCheckpointId = hoveredCheckpointId ?? cursorCheckpointId;

  const tickMarks = useMemo(() => {
    if (!hasData) return [];
    const count = 5;
    return Array.from({ length: count }, (_, idx) => {
      const ratio = idx / (count - 1);
      const timeMs = sliderMin + ratio * (sliderMax - sliderMin);
      return {
        key: idx,
        label: formatClock(Math.round(timeMs)),
      };
    });
  }, [hasData, sliderMin, sliderMax]);

  const exportStartPct = useMemo(() => {
    if (!hasData || durationMs <= 0 || exportStartMs === null || exportEndMs === null) return null;
    const clipStartMs = Math.min(exportStartMs, exportEndMs);
    return Math.max(0, Math.min(100, ((clipStartMs - sliderMin) / durationMs) * 100));
  }, [hasData, durationMs, exportStartMs, exportEndMs, sliderMin]);

  const exportEndPct = useMemo(() => {
    if (!hasData || durationMs <= 0 || exportStartMs === null || exportEndMs === null) return null;
    const clipEndMs = Math.max(exportStartMs, exportEndMs);
    return Math.max(0, Math.min(100, ((clipEndMs - sliderMin) / durationMs) * 100));
  }, [hasData, durationMs, exportStartMs, exportEndMs, sliderMin]);

  const activeClipRange = useMemo(() => {
    if (!clipModeEnabled || exportStartMs === null || exportEndMs === null) {
      return null;
    }
    return {
      startMs: Math.min(exportStartMs, exportEndMs),
      endMs: Math.max(exportStartMs, exportEndMs),
    };
  }, [clipModeEnabled, exportStartMs, exportEndMs]);

  const liveTailMs = useMemo(() => {
    if (
      source !== "live" ||
      mode !== "paused" ||
      latestLiveDataMs === null ||
      collectionEndMs === null
    ) {
      return 0;
    }

    return Math.max(0, latestLiveDataMs - collectionEndMs);
  }, [source, mode, latestLiveDataMs, collectionEndMs]);

  const hasLiveTail = liveTailMs > 0;

  const handleExportStartChange = (value: number) => {
    if (!hasData || !clipModeEnabled || exportEndMs === null) return;
    const next = Math.max(sliderMin, Math.min(exportEndMs, value));
    setExportStartMs(next);
  };

  const handleExportEndChange = (value: number) => {
    if (!hasData || !clipModeEnabled || exportStartMs === null) return;
    const next = Math.min(sliderMax, Math.max(exportStartMs, value));
    setExportEndMs(next);
  };

  const handleExportPecan = async () => {
    if (!hasData || isExporting) return;
    setIsExporting(true);

    try {
      const rangeStart = activeClipRange?.startMs ?? sliderMin;
      const rangeEnd   = activeClipRange?.endMs   ?? sliderMax;

      let frames: ReplayFrame[] = [];

      let epochBaseMs: number | undefined;

      if (source === "replay" && replaySession) {
        const minRelMs        = replaySession.frames[0]?.tRelMs ?? 0;
        const replayEpochBase = replaySession.startTimeMs - minRelMs;
        epochBaseMs = rangeStart;

        frames = replaySession.frames
          .filter((frame) => {
            const absTime = replayEpochBase + frame.tRelMs;
            return absTime >= rangeStart && absTime <= rangeEnd;
          })
          .map((frame) => {
            const absTime = typeof frame.tEpochMs === "number"
              ? frame.tEpochMs
              : replayEpochBase + frame.tRelMs;
            return {
              tRelMs:    Math.max(0, absTime - rangeStart),
              canId:     frame.canId,
              isExtended: frame.isExtended,
              direction: frame.direction,
              dlc:       frame.dlc,
              dataHex:   frame.dataHex,
            };
          });
      } else {
        epochBaseMs = rangeStart;

        // Hot-buffer frames for the range.
        const hotFrames: ReplayFrame[] = dataStore
          .getTrace()
          .filter((s) => s.timestamp >= rangeStart && s.timestamp <= rangeEnd)
          .map((s) => sampleToReplayFrame(s, rangeStart));

        // Cold-store frames for the same range (silently no-ops if OPFS unavailable).
        const coldRawFrames = await coldStore.loadRange(rangeStart, rangeEnd).catch(() => []);
        const coldFrames: ReplayFrame[] = coldRawFrames.map((f) => ({
          tRelMs:    Math.max(0, f.timestamp - rangeStart),
          tEpochMs:  f.timestamp,
          canId:     f.canId,
          isExtended: f.canId > 0x7FF,
          direction: f.direction,
          dlc:       f.dlc,
          dataHex:   Array.from(f.data.slice(0, f.dlc))
                       .map((b) => b.toString(16).padStart(2, "0"))
                       .join(""),
        }));

        // Merge hot + cold, sort by epoch time.
        frames = [...coldFrames, ...hotFrames].sort(
          (a, b) => (a.tEpochMs ?? 0) - (b.tEpochMs ?? 0)
        );
      }

      const dbcText = getActiveDbcText();
      const selectedFile = localStorage.getItem('dbc-selected-file') ?? undefined;
      const blob = new Blob([serializePecanV2({
        frames,
        epochBaseMs,
        decode: usingCachedDBC() ? {
          dbcName: selectedFile,
          dbcEmbedded: { format: "dbc", encoding: "utf-8", content: dbcText },
        } : undefined,
        timeline: {
          windowMs,
          lastCursorMs: Math.max(0, sliderValue - rangeStart),
          checkpoints: checkpoints
            .filter((cp) => cp.timeMs >= rangeStart && cp.timeMs <= rangeEnd)
            .map((cp) => ({
              id:     cp.id,
              label:  cp.label,
              tRelMs: Math.max(0, cp.timeMs - rangeStart),
            })),
        },
        plots: plotLayouts.length > 0 ? { layouts: plotLayouts } : undefined,
      })], { type: "application/json" });
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement("a");
      a.href     = url;
      a.download = `pecan_timeline_${formatLocalFilenameTimestamp(Date.now())}.pecan`;
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setIsExporting(false);
    }
  };

  const handleImportReplay = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }

    setIsImportingReplay(true);

    try {
      const parseResult = await parseReplayFile(file);
      if (parseResult.errors.length > 0 || parseResult.frames.length === 0) {
        const firstError = parseResult.errors[0]?.message ?? "No valid frames found in file.";
        setImportNotice({ kind: "error", message: `Replay import failed: ${firstError}` });
        return;
      }

      if (parseResult.frames.length > REPLAY_FRAME_HARD_CAP) {
        setPendingClipImport({
          frames: parseResult.frames,
          fileName: file.name,
          timelineMeta: parseResult.sessionMeta?.timeline,
          plotsMeta: parseResult.sessionMeta?.plots,
          decodeMeta: parseResult.sessionMeta?.decode,
        });
      } else {
        await loadReplayFrames(
          parseResult.frames,
          file.name,
          parseResult.sessionMeta?.timeline,
          parseResult.sessionMeta?.plots,
          parseResult.sessionMeta?.decode
        );
      }

      if (parseResult.warnings.length > 0) {
        setImportNotice({ kind: "info", message: `Replay imported with ${parseResult.warnings.length} warning(s).` });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown import error";
      setImportNotice({ kind: "error", message: `Replay import failed: ${message}` });
    } finally {
      setIsImportingReplay(false);
      event.target.value = "";
    }
  };

  useEffect(() => {
    localStorage.setItem(TIMELINE_COLLAPSED_KEY, String(collapsed));
  }, [collapsed]);

  const isAtLive = source === "live" && mode === "live";
  const behindLiveMs =
    source === "live" && mode === "paused" && latestLiveDataMs !== null
      ? Math.max(0, latestLiveDataMs - sliderValue)
      : 0;
  const cursorStates = stateBands.map((band) => ({
    ...band,
    current:
      band.segments.find((seg) => seg.startMs <= sliderValue && sliderValue < seg.endMs) ??
      band.segments[band.segments.length - 1],
  }));

  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const fileMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!fileMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!fileMenuRef.current?.contains(e.target as Node)) setFileMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [fileMenuOpen]);

  const handleClearCheckpoints = () => {
    const count = checkpoints.length;
    const what = count === 1 ? "the checkpoint" : `all ${count} checkpoints`;
    if (window.confirm(`Delete ${what}? This can't be undone.`)) clearCheckpoints();
  };

  const startClip = () => {
    if (!hasData) return;
    setClipModeEnabled(true);
    setExportStartMs(sliderMin);
    setExportEndMs(sliderMax);
    // Stop following live, so the range holds still while the handles move.
    seek(sliderValue);
  };

  const cancelClip = () => {
    setClipModeEnabled(false);
    setExportStartMs(null);
    setExportEndMs(null);
  };

  if (collapsed) {
    return (
      <div className="sticky top-0 z-20 mb-2 flex justify-end items-center gap-2">
        {source === "live" && mode === "paused" && (
          <button type="button" className="tl-btn tl-btn-live" onClick={goLive}>
            <Radio className="w-3.5 h-3.5" /> Go live
          </button>
        )}
        <button type="button" className="tl-btn" onClick={() => setCollapsed(false)} title="Show the timeline">
          {isAtLive || !hasData
            ? "Timeline"
            : `${playing ? "Playing" : "Paused"} at ${formatClock(sliderValue)}`}
          <ChevronDown className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  const fileMenuItem = (label: string, detail: string, onClick: () => void, disabled = false) => (
    <button
      type="button"
      role="menuitem"
      className="tl-menu-item"
      disabled={disabled}
      onClick={() => {
        setFileMenuOpen(false);
        onClick();
      }}
    >
      {label}
      <small>{detail}</small>
    </button>
  );

  return (
    <div className="timeline-box bg-data-module-bg rounded-md p-2.5 mb-2 border-[1px] border-white/10 sticky top-0 z-20 shadow-lg shadow-black/30">
      {pendingClipImport && (
        <ReplayImportClipModal
          frames={pendingClipImport.frames}
          fileName={pendingClipImport.fileName}
          onCancel={() => setPendingClipImport(null)}
          onConfirm={(framesToLoad) => {
            void loadReplayFrames(
              framesToLoad,
              pendingClipImport.fileName,
              pendingClipImport.timelineMeta,
              pendingClipImport.plotsMeta,
              pendingClipImport.decodeMeta
            );
            setPendingClipImport(null);
          }}
        />
      )}
      {importNotice && (
        <div
          className={`flex items-center gap-2 mb-1.5 rounded px-2.5 py-1 text-[11px] border-[1px] ${
            importNotice.kind === "error"
              ? "bg-red-500/15 border-red-400/40 text-red-300"
              : "bg-sky-500/15 border-sky-400/40 text-sky-200"
          }`}
        >
          <span className="flex-1">{importNotice.kind === "error" ? "⚠ " : ""}{importNotice.message}</span>
          <button
            type="button"
            className="font-bold leading-none opacity-70 hover:opacity-100"
            onClick={() => setImportNotice(null)}
            title="Dismiss"
          >
            ×
          </button>
        </div>
      )}
      {coldWarning && (
        <div className="flex items-center gap-2 mb-1.5 rounded bg-amber-500/15 border-[1px] border-amber-400/40 px-2.5 py-1 text-[11px] text-amber-300">
          <span className="flex-1">⚠ {coldWarning}</span>
          <button
            type="button"
            className="text-amber-400 hover:text-amber-200 font-bold leading-none"
            onClick={dismissColdWarning}
            title="Dismiss"
          >
            ×
          </button>
        </div>
      )}
      {/* It suggests changing browser, but plain HTTP is the cause on a base station. */}
      {showColdStoreSupportHint && !isViewerOnly() && (
        <div className="mb-1.5 rounded border-[1px] border-sky-400/35 bg-sky-500/10 px-2.5 py-1 text-[11px] text-sky-200">
          Cold-store persistence is unavailable in this browser/session. Timeline history and replay import features may be limited.
          For best long-session history, use a Chromium-based browser.
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className="tl-text mr-1 text-xs font-bold uppercase tracking-wider"
          title={hasData ? `${formatDuration(durationMs)} recorded, ${formatClock(sliderMin)} to ${formatClock(sliderMax)}` : undefined}
        >
          Timeline
        </span>

        {isAtLive ? (
          <button type="button" className="tl-btn tl-btn-icon" onClick={() => seek(sliderValue)} disabled={!hasData} title="Pause here" aria-label="Pause">
            <Pause className="w-3.5 h-3.5" />
          </button>
        ) : playing ? (
          <button type="button" className="tl-btn tl-btn-icon" onClick={pause} title="Pause" aria-label="Pause">
            <Pause className="w-3.5 h-3.5" />
          </button>
        ) : (
          <button type="button" className="tl-btn tl-btn-icon" onClick={play} disabled={!hasData} title="Play from here" aria-label="Play">
            <Play className="w-3.5 h-3.5" />
          </button>
        )}
        {!isAtLive && (
          <select
            className="tl-select"
            value={playbackSpeed}
            onChange={(e) => setPlaybackSpeed(Number(e.target.value))}
            aria-label="Playback speed"
            title="Playback speed"
          >
            {PLAYBACK_SPEEDS.map((speed) => (
              <option key={speed} value={speed}>{speed}×</option>
            ))}
          </select>
        )}

        {source === "live" && (isAtLive ? (
          <span className="tl-live-pill" title="Showing data as it arrives">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" /> LIVE
          </span>
        ) : (
          <button type="button" className="tl-btn tl-btn-live" onClick={goLive} disabled={!hasData} title="Jump to the newest data and follow it">
            <Radio className="w-3.5 h-3.5" /> Go live
          </button>
        ))}
        {source === "replay" && replaySession && (
          <>
            <span className="text-xs text-sky-300 truncate max-w-[14rem]" title={replaySession.fileName}>
              Replay: {replaySession.fileName}
            </span>
            <button type="button" className="tl-btn" onClick={clearReplaySession} title="Close the recording and go back to live">
              Close replay
            </button>
          </>
        )}

        <span className="tl-text text-xs font-mono tracking-normal">
          {hasData ? formatClock(sliderValue) : "Waiting for data…"}
          {behindLiveMs >= 1000 && <span className="tl-muted"> · {formatDuration(behindLiveMs)} behind live</span>}
        </span>
        {cursorStates.map((band) => band.current && (
          <span key={band.label} className="tl-text inline-flex items-center gap-1 text-[11px]" title={band.title}>
            <span className="w-2 h-2 rounded-full" style={{ background: band.current.color }} />
            {band.label} {band.current.name}
          </span>
        ))}
        {isColdLoading && (
          <span className="text-[10px] text-sky-400 animate-pulse" title="Loading older data from this browser's storage">
            Loading…
          </span>
        )}

        <div className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            className="tl-btn"
            onClick={() => addCheckpoint()}
            disabled={!hasData}
            title="Mark the cursor's time, to come back to"
          >
            <Flag className="w-3.5 h-3.5" /> Checkpoint
          </button>
          <div className="relative" ref={fileMenuRef}>
            <button
              type="button"
              className="tl-btn"
              onClick={() => setFileMenuOpen((open) => !open)}
              aria-haspopup="menu"
              aria-expanded={fileMenuOpen}
            >
              <FolderOpen className="w-3.5 h-3.5" /> {isImportingReplay ? "Opening…" : isExporting ? "Saving…" : "File"}
              <ChevronDown className="w-3.5 h-3.5" />
            </button>
            {fileMenuOpen && (
              <div className="tl-menu" role="menu">
                {fileMenuItem(
                  "Save the timeline",
                  "Everything on it as a .pecan file, with checkpoints and plots.",
                  () => void handleExportPecan(),
                  !hasData || isExporting
                )}
                {fileMenuItem("Save a clip…", "Pick a stretch with the orange handles, then save it.", startClip, !hasData)}
                {fileMenuItem(
                  "Open a recording…",
                  "A .pecan, CSV or BLF file, to scrub through here.",
                  () => replayFileInputRef.current?.click(),
                  isImportingReplay
                )}
                {fileMenuItem("Load plots and DBC…", "From a .pecan file, without its data.", () => configFileInputRef.current?.click())}
              </div>
            )}
          </div>
          <button
            type="button"
            className="tl-btn tl-btn-icon"
            onClick={() => setCollapsed(true)}
            title="Hide the timeline"
            aria-label="Hide the timeline"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
        </div>
        <input
          ref={replayFileInputRef}
          type="file"
          accept=".pecan,.json,.csv,.blf,text/csv,application/json"
          className="hidden"
          onChange={handleImportReplay}
          disabled={isImportingReplay}
        />
        <input
          ref={configFileInputRef}
          type="file"
          accept=".pecan,application/json"
          className="hidden"
          onChange={handleImportConfigOnly}
        />
      </div>

      <div className={stateBands.length > 0 ? "pl-9" : ""}>
        <div className="relative pt-3 pb-0.5">
          <div className="absolute inset-x-0 top-[13px] h-[1px] bg-white/12 rounded-full pointer-events-none" />
          {hasData && clipModeEnabled && exportStartPct !== null && exportEndPct !== null && (
            <div
              className="absolute top-[9px] h-[8px] rounded bg-orange-400/30 border-[1px] border-orange-300/55 pointer-events-none"
              style={{
                left: `${Math.min(exportStartPct, exportEndPct)}%`,
                width: `${Math.max(1, Math.abs(exportEndPct - exportStartPct))}%`,
              }}
            />
          )}
          <input
            type="range"
            min={sliderMin}
            max={Math.max(sliderMax, sliderMin + 1)}
            value={sliderValue}
            onChange={(e) => seek(Number(e.target.value))}
            disabled={!hasData}
            aria-label="Timeline position"
            className="timeline-range timeline-range-trace relative z-10 w-full"
          />
          {clipModeEnabled && (
            <input
              type="range"
              min={sliderMin}
              max={Math.max(sliderMax, sliderMin + 1)}
              value={exportStartMs ?? sliderMin}
              onChange={(e) => handleExportStartChange(Number(e.target.value))}
              disabled={!hasData}
              step={1}
              aria-label="Clip start"
              className="timeline-range timeline-range-clip timeline-range-clip-start absolute inset-x-0 top-0 z-20 w-full"
            />
          )}
          {clipModeEnabled && (
            <input
              type="range"
              min={sliderMin}
              max={Math.max(sliderMax, sliderMin + 1)}
              value={exportEndMs ?? sliderMax}
              onChange={(e) => handleExportEndChange(Number(e.target.value))}
              disabled={!hasData}
              step={1}
              aria-label="Clip end"
              className="timeline-range timeline-range-clip timeline-range-clip-end absolute inset-x-0 top-0 z-20 w-full"
            />
          )}
          {hasData &&
            checkpointPercents.map((checkpoint) => (
              <button
                key={checkpoint.id}
                type="button"
                className={`timeline-checkpoint timeline-checkpoint-trace absolute top-[8px] -translate-x-1/2 opacity-90 ${
                  activeCheckpointId === checkpoint.id ? "timeline-checkpoint-active" : ""
                }`}
                style={{ left: `${checkpoint.pct}%` }}
                onClick={() => jumpToCheckpoint(checkpoint.id)}
                onMouseEnter={() => setHoveredCheckpointId(checkpoint.id)}
                onMouseLeave={() => setHoveredCheckpointId(null)}
                title={`${checkpoint.label} (${formatClock(checkpoint.timeMs)})`}
              />
            ))}
          {hasLiveTail && (
            <div
              className="absolute right-0 top-[4px] text-emerald-300 text-[11px] font-mono font-bold pointer-events-none animate-pulse"
              title="Newer data has arrived. Go live to see it."
            >
              {">"}
            </div>
          )}
        </div>

        {stateBands.length > 0 && (
          <StateBands bands={stateBands} startMs={sliderMin} durationMs={durationMs} />
        )}

        {tickMarks.length > 0 && (
          <div className="tl-muted mt-1 flex items-center justify-between text-[10px] font-mono tracking-normal">
            {tickMarks.map((tick) => (
              <span key={tick.key}>{tick.label}</span>
            ))}
          </div>
        )}
      </div>

      {hasData && activeClipRange && (
        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-orange-200/90">
          <span className="font-mono">
            Clip {formatClockPrecise(activeClipRange.startMs)} to {formatClockPrecise(activeClipRange.endMs)}
          </span>
          <span className="tl-muted">Drag the orange handles to change it.</span>
          <button type="button" className="tl-btn" onClick={() => void handleExportPecan()} disabled={isExporting}>
            {isExporting ? "Saving…" : "Save clip"}
          </button>
          <button type="button" className="tl-btn" onClick={cancelClip}>
            Cancel
          </button>
        </div>
      )}

      {checkpoints.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          {checkpoints.map((checkpoint) => (
            <div
              key={checkpoint.id}
              className={`tl-btn !px-1.5 gap-1 ${activeCheckpointId === checkpoint.id ? "timeline-checkpoint-chip-active" : ""}`}
              onMouseEnter={() => setHoveredCheckpointId(checkpoint.id)}
              onMouseLeave={() => setHoveredCheckpointId(null)}
            >
              <button type="button" onClick={() => jumpToCheckpoint(checkpoint.id)} title="Go to this checkpoint">
                {checkpoint.label} · {formatClock(checkpoint.timeMs)}
              </button>
              <button
                type="button"
                onClick={() => deleteCheckpoint(checkpoint.id)}
                className="opacity-60 hover:opacity-100 px-0.5"
                title="Delete checkpoint"
                aria-label={`Delete ${checkpoint.label}`}
              >
                ×
              </button>
            </div>
          ))}
          <button type="button" className="tl-btn" onClick={handleClearCheckpoints}>
            Clear all
          </button>
        </div>
      )}
    </div>
  );
}

export default TimelineBar;
