import { useEffect, useRef, useState } from "react";
import Plotly from "plotly.js-dist-min";
import { Plus, X } from "lucide-react";
import { dataStore } from "../lib/DataStore";
import { createGrafanaDashboard } from "../services/GrafanaService";
import { useTimeline } from "../context/TimelineContext";
import { getSignalAxisDef, getValueDefs, type DbcSignalRef } from "../utils/canProcessor";
import { assignAxes, formatPlotValue, placeAxes, signalValueFormat, type PlotScale } from "../lib/plotScale";
import { displayUnit } from "./systemlink/liveHooks";
import SignalSearchBox from "./SignalSearchBox";

/** Set in Settings: "dynamic" fits plots to their data, anything else uses DBC ranges. */
const PLOT_AXIS_RANGE_KEY = "pecan:plot-axis-range-source";
const STATE_OVERLAY_MSG_ID = "0x7D2";
const STATE_OVERLAY_SIGNAL = "State";

/** Line colours, chosen to stay apart from each other on dark and light backgrounds. */
const PLOT_COLORS = ["#38bdf8", "#fb923c", "#a3e635", "#e879f9", "#facc15", "#2dd4bf", "#f87171"];
const colorOf = (index: number) => PLOT_COLORS[index % PLOT_COLORS.length];

/** Room for a y axis's tick labels: numbers, or state names like PRECHARGE_ENABLE. */
const AXIS_WIDTH_PX = 46;
const NAMED_AXIS_WIDTH_PX = 104;

// Long enough to tell PRECHARGE_ENABLE from PRECHARGE_OK.
const TICK_MAX_CHARS = 16;
const truncate = (s: string) => (s.length > TICK_MAX_CHARS ? s.slice(0, TICK_MAX_CHARS - 1) + "…" : s);

// Returns downsample resolution in ms, or null for no downsampling (raw points).
function calculateDownsampleResolution(windowMs: number): number | null {
  if (windowMs <= 30000) return null;
  return 100;
}

/** Plotly refuses to resize a plot that isn't drawn or isn't on screen. */
function resizePlot(el: HTMLDivElement) {
  if (!el.isConnected || el.clientWidth === 0 || !el.querySelector(".main-svg")) return;
  // Typed as void, but it returns a promise that rejects if the plot went away meanwhile.
  Promise.resolve(Plotly.Plots.resize(el) as unknown).catch(() => {});
}

function defaultPlotScale(): PlotScale {
  return localStorage.getItem(PLOT_AXIS_RANGE_KEY) === "dynamic" ? "auto" : "dbc";
}

export interface PlotSignal {
  msgID: string;
  signalName: string;
  messageName: string;
  unit: string;
}

interface PlotManagerProps {
  plotId: string;
  signals: PlotSignal[];
  timeWindowMs: number;
  cursorTimeMs: number;
  isLive: boolean;
  onRemoveSignal: (msgID: string, signalName: string) => void;
  onClosePlot: () => void;
  onAddSignal?: (signal: PlotSignal) => void;
  /** Offered when adding a signal to this plot. */
  dbcSignals?: DbcSignalRef[];
  /** How the y axes are scaled. Without it the plot follows Settings, and remembers a change itself. */
  scale?: PlotScale;
  onScaleChange?: (scale: PlotScale) => void;
  /** The chart's height in pixels, not counting its header. */
  heightPx?: number;
  /** How often a live plot redraws, in ms. */
  refreshMs?: number;
}

function PlotManager({
  plotId,
  signals,
  timeWindowMs,
  cursorTimeMs,
  isLive,
  onRemoveSignal,
  onClosePlot,
  onAddSignal,
  dbcSignals = [],
  scale: scaleProp,
  onScaleChange,
  heightPx = 260,
  refreshMs = 100,
}: PlotManagerProps) {
  const plotRef = useRef<HTMLDivElement>(null);
  const valueRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const { checkpoints } = useTimeline();
  const [localScale, setLocalScale] = useState<PlotScale | null>(null);
  const scale = scaleProp ?? localScale ?? defaultPlotScale();
  const [adding, setAdding] = useState(false);

  // Plotly fits the window on its own, but not a card that changes size.
  useEffect(() => {
    const el = plotRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => resizePlot(el));
    ro.observe(el);
    return () => {
      ro.disconnect();
      Plotly.purge(el);
    };
  }, []);

  useEffect(() => {
    const el = plotRef.current;
    if (!el || signals.length === 0) return;

    const { axisOf, axes } = assignAxes(signals, scale, (name) => ({
      def: getSignalAxisDef(name),
      valueNames: getValueDefs(name),
    }));
    const units = signals.map((signal) => displayUnit(signal.unit || getSignalAxisDef(signal.signalName)?.unit));
    const formats = signals.map((signal) => signalValueFormat(getSignalAxisDef(signal.signalName)));

    const updatePlot = () => {
      const windowEndMs = isLive ? Date.now() : cursorTimeMs;
      const windowStartMs = windowEndMs - timeWindowMs;
      const resolution = calculateDownsampleResolution(timeWindowMs);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const traces: any[] = [];
      const latest: string[] = signals.map(() => "—");

      // Read theme-aware colors from CSS variables
      const styles = getComputedStyle(document.body);
      const paperBg = styles.getPropertyValue("--color-data-module-bg").trim() || "#20202f";
      const plotBg = styles.getPropertyValue("--color-background").trim() || "#0d0c11";
      const fontColor = styles.getPropertyValue("--color-text-secondary").trim() || "#cbd5e1";
      const gridColor = "rgba(148, 163, 184, 0.16)";

      const visibleCheckpointLines = checkpoints
        .filter(
          (checkpoint) =>
            checkpoint.timeMs >= windowStartMs && checkpoint.timeMs <= windowEndMs
        )
        .map((checkpoint) => {
          const x = (checkpoint.timeMs - windowEndMs) / 1000;
          return {
            type: "line",
            xref: "x",
            yref: "paper",
            x0: x,
            x1: x,
            y0: 0,
            y1: 1,
            line: {
              color: "rgba(251, 191, 36, 0.65)",
              width: 1,
              dash: "dot",
            },
          };
        });

      const checkpointAnnotations = checkpoints
        .filter(
          (checkpoint) =>
            checkpoint.timeMs >= windowStartMs && checkpoint.timeMs <= windowEndMs
        )
        .map((checkpoint, idx) => {
          const x = (checkpoint.timeMs - windowEndMs) / 1000;
          return {
            x,
            y: idx % 2 === 0 ? 1.0 : 0.92,
            xref: "x",
            yref: "paper",
            text: checkpoint.label,
            showarrow: false,
            xanchor: "left",
            yanchor: "bottom",
            bgcolor: "rgba(251, 191, 36, 0.22)",
            bordercolor: "rgba(251, 191, 36, 0.55)",
            borderpad: 2,
            font: {
              size: 10,
              color: "#fde68a",
            },
            align: "left",
          };
        });

      // VCU state transitions — dashed vertical line + small label per state change
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const stateLines: any[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const stateAnnotations: any[] = [];
      {
        const stateHistory = dataStore.getHistoryAt(STATE_OVERLAY_MSG_ID, timeWindowMs, windowEndMs);
        const stateDefs = getValueDefs(STATE_OVERLAY_SIGNAL);
        const transitions: { x: number; label: string }[] = [];
        let prevState: number | null = null;
        for (const sample of stateHistory) {
          const sd = sample.data[STATE_OVERLAY_SIGNAL];
          if (sd === undefined) continue;
          const v = sd.sensorReading;
          if (prevState === null || v !== prevState) {
            if (prevState !== null) {
              transitions.push({
                x: (sample.timestamp - windowEndMs) / 1000,
                label: stateDefs?.[v] ?? `State ${v}`,
              });
            }
            prevState = v;
          }
        }
        // Stagger labels into vertical lanes so their fixed-pixel-width boxes never
        // overlap horizontally. A label only reuses a lane once the previous label in
        // that lane has ended (its right edge, in seconds, clears this label's x).
        const windowSec = timeWindowMs / 1000;
        // Approximate the plot area width to convert a label's pixel width into seconds.
        // leftMargin isn't computed yet here, so estimate the axis/padding gutter.
        const plotAreaPx = Math.max(1, (plotRef.current?.clientWidth ?? 600) - 100);
        const pxPerSec = plotAreaPx / windowSec;
        const CHAR_PX = 5.6; // ~9px-font glyph advance
        const PAD_PX = 12;   // border + breathing room between adjacent boxes
        const LANES = 4;
        const laneRightEdge: number[] = new Array(LANES).fill(-Infinity);
        for (const t of transitions) {
          stateLines.push({
            type: "line",
            xref: "x",
            yref: "paper",
            x0: t.x,
            x1: t.x,
            y0: 0,
            y1: 1,
            line: { color: "rgba(96, 165, 250, 0.55)", width: 1, dash: "dash" },
          });
          const widthSec = (t.label.length * CHAR_PX + PAD_PX) / pxPerSec;
          // First lane whose previous label has cleared; else the one that frees soonest.
          let lane = 0;
          let foundFree = false;
          for (let i = 0; i < LANES; i++) {
            if (t.x >= laneRightEdge[i]) { lane = i; foundFree = true; break; }
          }
          if (!foundFree) {
            for (let i = 1; i < LANES; i++) {
              if (laneRightEdge[i] < laneRightEdge[lane]) lane = i;
            }
          }
          laneRightEdge[lane] = t.x + widthSec;
          stateAnnotations.push({
            x: t.x,
            y: lane * 0.11,
            xref: "x",
            yref: "paper",
            text: t.label,
            showarrow: false,
            xanchor: "left",
            yanchor: "bottom",
            bgcolor: "rgba(96, 165, 250, 0.18)",
            bordercolor: "rgba(96, 165, 250, 0.5)",
            borderpad: 2,
            font: { size: 9, color: "#bfdbfe" },
          });
        }
      }

      signals.forEach((signal, index) => {
        const history = dataStore.getHistoryAt(signal.msgID, timeWindowMs, windowEndMs);
        const xData: number[] = [];
        const yData: number[] = [];

        if (history.length > 0) {
          if (resolution === null) {
            for (const sample of history) {
              const signalData = sample.data[signal.signalName];
              if (signalData === undefined) continue;
              xData.push((sample.timestamp - windowEndMs) / 1000);
              yData.push(signalData.sensorReading);
            }
          } else {
            let currentBinStart =
              Math.floor(history[0].timestamp / resolution) * resolution;
            let currentSum = 0;
            let currentCount = 0;

            for (const sample of history) {
              const signalData = sample.data[signal.signalName];
              if (signalData === undefined) continue;

              const sampleBin =
                Math.floor(sample.timestamp / resolution) * resolution;

              if (sampleBin === currentBinStart) {
                currentSum += signalData.sensorReading;
                currentCount++;
              } else {
                if (currentCount > 0) {
                  xData.push((currentBinStart - windowEndMs) / 1000);
                  yData.push(currentSum / currentCount);
                }
                currentBinStart = sampleBin;
                currentSum = signalData.sensorReading;
                currentCount = 1;
              }
            }

            if (currentCount > 0) {
              xData.push((currentBinStart - windowEndMs) / 1000);
              yData.push(currentSum / currentCount);
            }
          }
        }

        if (xData.length > 0) {
          const axisIdx = axisOf[index];
          const valueDefs = axes[axisIdx].valueNames ?? getValueDefs(signal.signalName);
          const unit = units[index];
          traces.push({
            x: xData,
            y: yData,
            type: "scatter",
            mode: "lines",
            name: signal.signalName,
            yaxis: axisIdx === 0 ? "y" : `y${axisIdx + 1}`,
            line: { width: 1.5, color: colorOf(index) },
            ...(valueDefs
              ? {
                  text: yData.map((v) => valueDefs[v] ?? String(v)),
                  hovertemplate: `${signal.signalName}: %{text}<extra></extra>`,
                }
              : { hovertemplate: `${signal.signalName}: %{y:.4~g}${unit ? " " + unit : ""}<extra></extra>` }),
          });
          const last = yData[yData.length - 1];
          latest[index] = valueDefs?.[last] ?? formatPlotValue(last, formats[index].decimals);
        }
      });

      signals.forEach((_, index) => {
        const span = valueRefs.current[index];
        if (span && span.textContent !== latest[index]) span.textContent = latest[index];
      });

      const placement = placeAxes(
        axes.map((axis) => (axis.valueNames ? NAMED_AXIS_WIDTH_PX : AXIS_WIDTH_PX)),
        el.clientWidth || 600,
      );
      const stacked = placement.placements.filter((p) => p.visible).length > 2;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const layout: any = {
        xaxis: {
          domain: placement.domain,
          range: [-(timeWindowMs / 1000), 0],
          ticksuffix: "s",
          zeroline: false,
          gridcolor: gridColor,
          tickfont: { size: 10 },
        },
        margin: { t: 6, r: placement.marginRightPx, b: 22, l: placement.marginLeftPx },
        paper_bgcolor: paperBg,
        plot_bgcolor: plotBg,
        font: { color: fontColor, size: 10 },
        showlegend: false,
        hovermode: "x unified",
        hoverlabel: { font: { size: 11 } },
        shapes: [...visibleCheckpointLines, ...stateLines],
        annotations: [...checkpointAnnotations, ...stateAnnotations],
      };
      axes.forEach((axis, i) => {
        const only = axis.signals.length === 1 ? axis.signals[0] : null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const cfg: any = {
          zeroline: false,
          gridcolor: gridColor,
          showgrid: i === 0,
          tickfont: { size: 10, color: only !== null && axes.length > 1 ? colorOf(only) : fontColor },
        };
        if (axis.range) {
          const pad = axis.valueNames ? 0 : (axis.range[1] - axis.range[0]) * 0.04;
          cfg.range = [axis.range[0] - pad, axis.range[1] + pad];
          cfg.autorange = false;
        } else {
          cfg.autorange = true;
        }
        if (axis.valueNames) {
          const entries = Object.entries(axis.valueNames)
            .map(([k, v]) => [Number(k), v] as [number, string])
            .sort((a, b) => a[0] - b[0]);
          cfg.tickmode = "array";
          cfg.tickvals = entries.map(([k]) => k);
          cfg.ticktext = entries.map(([, v]) => truncate(v));
        }
        const place = placement.placements[i];
        if (i > 0) cfg.overlaying = "y";
        cfg.side = place.side;
        if (place.position !== null) {
          cfg.anchor = "free";
          cfg.position = place.position;
        }
        // With axes side by side, a line down each shows where one's labels end.
        if (stacked) {
          cfg.showline = true;
          cfg.linecolor = only !== null ? colorOf(only) : fontColor;
          cfg.linewidth = 1;
        }
        // Too narrow for this one's labels; hovering still gives the values.
        if (!place.visible) cfg.visible = false;
        layout[i === 0 ? "yaxis" : `yaxis${i + 1}`] = cfg;
      });

      // No toolbar: it would cover the top of a short plot. Drag to zoom, double-click to reset.
      const config: Partial<Plotly.Config> = { responsive: true, displayModeBar: false };
      void Plotly.react(el, traces, layout, config);
    };

    updatePlot();
    if (!isLive) return;
    const updateInterval = setInterval(updatePlot, refreshMs);
    return () => clearInterval(updateInterval);
  }, [signals, timeWindowMs, plotId, cursorTimeMs, isLive, checkpoints, scale, refreshMs]);

  useEffect(() => {
    if (plotRef.current) resizePlot(plotRef.current);
  }, [heightPx]);

  const [grafanaStatus, setGrafanaStatus] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [grafanaError, setGrafanaError] = useState("");

  const handleOpenInGrafana = async () => {
    if (signals.length === 0) return;
    setGrafanaStatus("loading");
    setGrafanaError("");
    try {
      const result = await createGrafanaDashboard(signals);
      setGrafanaStatus("success");
      window.open(result.url, "_blank", "noopener");
    } catch (err: unknown) {
      setGrafanaStatus("error");
      setGrafanaError(err instanceof Error ? err.message : "Unknown error");
    }
  };

  const changeScale = () => {
    const next: PlotScale = scale === "dbc" ? "auto" : "dbc";
    if (onScaleChange) onScaleChange(next);
    else setLocalScale(next);
  };

  return (
    <div className="bg-data-module-bg rounded-md flex flex-col min-w-0">
      <div className="flex items-start gap-2 px-2 pt-1.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 min-w-0 flex-1">
          {signals.map((signal, index) => (
            <span
              key={`${signal.msgID}-${signal.signalName}`}
              className="inline-flex items-center gap-1.5 text-xs min-w-0"
              title={`${signal.signalName} in ${signal.messageName} (${signal.msgID})`}
            >
              <span className="w-3 h-[3px] rounded-full shrink-0" style={{ background: colorOf(index) }} />
              <span className="tl-text truncate max-w-[12rem]">{signal.signalName}</span>
              <span
                ref={(span) => {
                  valueRefs.current[index] = span;
                }}
                className="tl-text font-mono font-semibold tabular-nums text-right"
                style={getValueDefs(signal.signalName) ? undefined : { minWidth: `${signalValueFormat(getSignalAxisDef(signal.signalName)).widthCh}ch` }}
              >
                —
              </span>
              <span className="tl-muted">{displayUnit(signal.unit || getSignalAxisDef(signal.signalName)?.unit)}</span>
              <button
                type="button"
                className="plot-icon-btn plot-icon-btn-sm"
                onClick={() => onRemoveSignal(signal.msgID, signal.signalName)}
                aria-label={`Remove ${signal.signalName}`}
                title={`Remove ${signal.signalName}`}
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          {onAddSignal && (
            <button
              type="button"
              className="plot-icon-btn"
              onClick={() => setAdding((on) => !on)}
              aria-expanded={adding}
              aria-label="Add a signal to this plot"
              title="Add a signal to this plot"
            >
              <Plus size={14} />
            </button>
          )}
          <button
            type="button"
            className="plot-icon-btn plot-icon-btn-text"
            onClick={changeScale}
            title={
              scale === "dbc"
                ? "Y axes use each signal's DBC range, where the DBC gives a real one. Click to fit them to the data instead."
                : "Y axes fit the data on screen. Click to use each signal's DBC range instead."
            }
          >
            {scale === "dbc" ? "DBC" : "FIT"}
          </button>
          {import.meta.env.VITE_INTERNAL && (
            <button
              type="button"
              className="plot-icon-btn plot-icon-btn-text"
              onClick={handleOpenInGrafana}
              disabled={grafanaStatus === "loading"}
              title={grafanaStatus === "error" ? grafanaError : "Open these signals in Grafana"}
            >
              {grafanaStatus === "loading" ? "…" : "Grafana"}
            </button>
          )}
          <button type="button" className="plot-icon-btn" onClick={onClosePlot} aria-label="Close plot" title="Close plot">
            <X size={14} />
          </button>
        </div>
      </div>

      {adding && onAddSignal && (
        <div className="px-2 pt-1">
          <SignalSearchBox
            autoFocus
            label={`plot ${plotId}`}
            placeholder="Add a signal to this plot"
            signals={dbcSignals}
            onPick={(s) => {
              onAddSignal({ msgID: s.msgID, signalName: s.signalName, messageName: s.messageName, unit: s.unit });
              setAdding(false);
            }}
            onCancel={() => setAdding(false)}
          />
        </div>
      )}

      <div ref={plotRef} className="w-full" style={{ height: heightPx }} />
    </div>
  );
}

export default PlotManager;
