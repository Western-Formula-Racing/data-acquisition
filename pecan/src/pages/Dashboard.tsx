import React, { useState, useEffect, useRef, useMemo, useCallback, lazy, Suspense } from "react";
import { useSearchParams } from "react-router";
import DataCard from "../components/DataCard";
import DataRow from "../components/DataRow";
import PlotManager from "../components/PlotManager";
import type { PlotSignal } from "../components/PlotManager";
import PlotControls from "../components/PlotControls";
import TracePanel from "../components/TracePanel";
import { dataStore } from "../lib/DataStore";
import { determineCategory, getCategoryRank } from "../config/categories";
import { getActiveDbcSignals } from "../utils/canProcessor";
import SignalSearchBox from "../components/SignalSearchBox";
import { useAllLatestMessages, useDataStoreStats } from "../lib/useDataStore";
import TourGuide from "../components/TourGuide";
import { isViewerOnly } from "../lib/baseStation";
import type { TourStep } from "../components/TourGuide";
import { useRemoteConfig } from "../lib/useRemoteConfig";
import { HelpCircle, ArrowDownAZ, ArrowUpZA, Tag, ArrowDown01, ArrowUp10, LayoutList, LayoutGrid, Search, X } from "lucide-react";
import TimelineBar from "../components/TimelineBar";
import { useTimeline } from "../context/TimelineContext";
import type { ReplayPlotLayout } from "../types/replay";
import type { PlotScale } from "../lib/plotScale";
import DbcMismatchAlert from "../components/DbcMismatchAlert";

const Trace = lazy(() => import("./Trace"));

interface Plot {
  id: string;
  signals: PlotSignal[];
  /** How this plot's y axes are scaled; Settings decides when it isn't set. */
  scale?: PlotScale;
}

type DashTab = "messages" | "plots" | "trace";
const DASH_TABS: Array<{ id: DashTab; label: string; title: string }> = [
  { id: "messages", label: "Messages", title: "The latest value of every CAN message" },
  { id: "plots", label: "Plots", title: "Signals over time" },
  { id: "trace", label: "Trace", title: "Every raw CAN frame as it arrives" },
];
const isDashTab = (value: string | null): value is DashTab => DASH_TABS.some((t) => t.id === value);
const DASH_TAB_KEY = "dash:tab";

/** Plot heights, in pixels, and how many plots fit across a wide screen. */
const PLOT_HEIGHTS = { S: 150, M: 230, L: 340 } as const;
type PlotHeight = keyof typeof PLOT_HEIGHTS;
const PLOT_COLUMN_CLASSES: Record<number, string> = {
  1: "grid-cols-1",
  2: "grid-cols-1 lg:grid-cols-2",
  3: "grid-cols-1 md:grid-cols-2 xl:grid-cols-3",
};
const PLOT_LAYOUT_KEY = "dash:plot-layout";

function loadPlotLayout(): { columns: number; height: PlotHeight } {
  try {
    const raw = JSON.parse(localStorage.getItem(PLOT_LAYOUT_KEY) ?? "{}");
    return {
      columns: [1, 2, 3].includes(raw.columns) ? raw.columns : 2,
      height: raw.height in PLOT_HEIGHTS ? raw.height : "M",
    };
  } catch {
    return { columns: 2, height: "M" };
  }
}

function nextPlotCounter(plots: Plot[]): number {
  const maxId = plots.reduce((max, plot) => {
    const parsed = Number(plot.id);
    if (Number.isFinite(parsed)) {
      return Math.max(max, parsed);
    }
    return max;
  }, 0);

  return maxId + 1;
}

const TOUR_STEPS: TourStep[] = [
  {
    targetId: "dash-view-toggle",
    title: "View Modes",
    content: "Switch between 'Grid View' (Cards) and 'List View' (Compact Rows) here.",
    position: "bottom"
  },
  {
    targetId: "dash-sort-btn",
    title: "Sorting",
    content: "Click here to sort messages by Name, ID, or Category.",
    position: "bottom"
  },
  {
    targetId: "tour-signal-label",
    title: "Interactive Signals",
    content: "Click this signal name to open the Plot Controls menu.",
    position: "right",
    waitForInteraction: true
  },
  {
    targetId: "tour-new-plot-btn",
    title: "Create Plot",
    content: "Click 'New Plot' to start visualizing this data.",
    position: "right",
    waitForInteraction: true
  },
  {
    targetId: "dash-tab-plots",
    title: "Plots",
    content: "Your plot is in the Plots tab. A plot can hold several signals, and each kind gets its own scale.",
    position: "bottom"
  }
];

function Dashboard() {
  // Sorting and View State
  // =====================================================================
  const [searchParams, setSearchParams] = useSearchParams();
  const highlightMsgID = searchParams.get("msgID");

  // The tab is in the URL, so a reload or a shared link opens the same one.
  const tabParam = searchParams.get("tab");
  const tab: DashTab = isDashTab(tabParam)
    ? tabParam
    : highlightMsgID
      ? "messages"
      : (() => {
          const saved = localStorage.getItem(DASH_TAB_KEY);
          return isDashTab(saved) ? saved : "messages";
        })();
  const selectTab = useCallback((next: DashTab) => {
    localStorage.setItem(DASH_TAB_KEY, next);
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      params.set("tab", next);
      if (next !== "trace") params.delete("filter");
      return params;
      // Without flushSync the router applies this as a transition, which live data keeps
      // interrupting: the tab took up to 10 s to change while the car was sending.
    }, { replace: true, flushSync: true });
  }, [setSearchParams]);

  const [messageFilter, setMessageFilter] = useState("");
  const [plotLayout, setPlotLayout] = useState(loadPlotLayout);
  useEffect(() => {
    localStorage.setItem(PLOT_LAYOUT_KEY, JSON.stringify(plotLayout));
  }, [plotLayout]);
  const [plotToast, setPlotToast] = useState<string | null>(null);
  useEffect(() => {
    if (!plotToast) return;
    const timer = setTimeout(() => setPlotToast(null), 4000);
    return () => clearTimeout(timer);
  }, [plotToast]);
  const shouldExpand = searchParams.get("expand") === "true";

  const [sortingMethod, setSortingMethod] = useState("name");
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [tickUpdate, setTickUpdate] = useState(Date.now());
  const [currentSortIcon, setCurrentSortIcon] = useState<React.ReactNode>(<ArrowDownAZ size={20} />);
  const [viewMode, setViewMode] = useState<"cards" | "list">("list");

  const [tourOpen, setTourOpen] = useState(false);
  const [currentTourStep, setCurrentTourStep] = useState(0);
  const [showPerfOverlay, setShowPerfOverlay] = useState(() =>
    localStorage.getItem("perf-overlay-enabled") === "true"
  );

  // Listen for perf overlay setting changes
  useEffect(() => {
    const handlePerfChange = () => {
      setShowPerfOverlay(localStorage.getItem("perf-overlay-enabled") === "true");
    };
    window.addEventListener("perf-overlay-changed", handlePerfChange);
    return () => window.removeEventListener("perf-overlay-changed", handlePerfChange);
  }, []);

  // Plotting State
  // =====================================================================
  const [plots, setPlots] = useState<Plot[]>(() => {
    try {
      const raw = localStorage.getItem("dash:plots");
      if (raw) return JSON.parse(raw) as Plot[];
    } catch { /* ignore */ }
    return [];
  });
  const livePlotsSnapshotRef = useRef<Plot[] | null>(null);
  // Stores the loadedAtMs of the replay session whose layout has been applied,
  // or false when no replay layout is active. Using the timestamp rather than a
  // plain boolean means re-importing a different .pecan file always triggers a
  // fresh layout swap.
  const replayLayoutAppliedRef = useRef<number | false>(false);
  const [plotControls, setPlotControls] = useState<{
    visible: boolean;
    signalInfo: {
      msgID: string;
      signalName: string;
      messageName: string;
      unit: string;
    } | null;
    position: { x: number; y: number };
  }>({
    visible: false,
    signalInfo: null,
    position: { x: 0, y: 0 },
  });

  const sortingFilter = useRef({
    name: 0,
    category: 0,
    id: 1,
    prev: "",
  });

  // Cloud Sync
  // =====================================================================
  const { session, saveConfig, loadConfig } = useRemoteConfig();

  // Load config on login
  useEffect(() => {
    if (session) {
      loadConfig().then((config) => {
        if (config) {
          console.log("Applying remote config...");
          if (config.plots) setPlots(config.plots);
          if (config.viewMode) setViewMode(config.viewMode as "cards" | "list");
          if (config.sortingMethod) setSortingMethod(config.sortingMethod);
        }
      });
    }
  }, [session]); // Only run when session changes (login)

  // Save config on changes
  useEffect(() => {
    if (session) {
      saveConfig({
        plots,
        viewMode,
        sortingMethod,
      });
    }
  }, [plots, viewMode, sortingMethod, session, saveConfig]);

  // Persist plots locally so they survive page refresh
  useEffect(() => {
    try {
      localStorage.setItem("dash:plots", JSON.stringify(plots));
    } catch { /* ignore */ }
  }, [plots]);

  // Live-apply plot layout when imported via "Import Config Only" from ReplayViewer.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<Plot[]>).detail;
      if (Array.isArray(detail) && detail.length > 0) {
        setPlots(detail);
      }
    };
    window.addEventListener("pecan:plots-imported", handler);
    return () => window.removeEventListener("pecan:plots-imported", handler);
  }, []);

  // Data
  // =====================================================================

  // Use the DataStore hooks to get all latest messages
  const allLatestMessages = useAllLatestMessages("live");
  const dataStoreStats = useDataStoreStats();
  const {
    source: timelineSource,
    windowMs: plotTimeWindow,
    setWindowMs: setPlotTimeWindow,
    selectedTimeMs,
    mode: timelineMode,
    replaySession,
  } = useTimeline();

  const replayPlotLayoutsForExport = useMemo<ReplayPlotLayout[]>(() => {
    return plots.map((plot) => ({
      id: plot.id,
      title: `Plot ${plot.id}`,
      series: plot.signals.map((signal) => ({
        msgId: signal.msgID,
        signalName: signal.signalName,
      })),
    }));
  }, [plots]);

  useEffect(() => {
    if (timelineSource === "replay") {
      // Skip if we've already applied the layout for this exact replay session.
      if (replayLayoutAppliedRef.current === replaySession?.loadedAtMs) {
        return;
      }

      // Snapshot live plots only on the first replay mount (not on re-imports).
      if (replayLayoutAppliedRef.current === false) {
        livePlotsSnapshotRef.current = plots;
      }

      const importedLayouts = replaySession?.plots?.layouts ?? [];

      if (importedLayouts.length > 0) {
        const importedPlots: Plot[] = importedLayouts
          .map((layout) => ({
            id: String(layout.id),
            signals: layout.series.map((series) => {
              const latestSample = dataStore.getLatest(series.msgId, "replay");
              const unit = latestSample?.data?.[series.signalName]?.unit ?? "";
              return {
                msgID: series.msgId,
                signalName: series.signalName,
                messageName: latestSample?.messageName ?? `CAN_${series.msgId}`,
                unit,
              };
            }),
          }))
          .filter((plot) => plot.signals.length > 0);

        if (importedPlots.length > 0) {
          setPlots(importedPlots);
        }
      }

      // Mark this session's layout as applied.
      replayLayoutAppliedRef.current = replaySession?.loadedAtMs ?? Date.now();
      return;
    }

    // Returning to live — only restore if we had actually applied a replay layout.
    if (replayLayoutAppliedRef.current === false) {
      return;
    }

    const snapshot = livePlotsSnapshotRef.current;
    if (snapshot) {
      setPlots(snapshot);
    }

    livePlotsSnapshotRef.current = null;
    replayLayoutAppliedRef.current = false;
  }, [timelineSource, replaySession?.loadedAtMs]);

  const [performanceStats, setPerformanceStats] = useState({
    memoryUsage: "N/A" as string | number,
    fps: 0,
  });

  const frameCountRef = useRef(0);
  const lastFpsUpdateRef = useRef(Date.now());

  // TEMPORARY: Expose dataStore to console for testing
  useEffect(() => {
    (window as any).dataStore = dataStore;
  }, []);

  // Performance monitoring (only active when the performance overlay is enabled)
  useEffect(() => {
    if (!showPerfOverlay) return;

    let rafId: number;
    frameCountRef.current = 0;
    lastFpsUpdateRef.current = Date.now();

    // FPS monitoring
    const updateFPS = () => {
      frameCountRef.current++;
      const now = Date.now();
      if (now - lastFpsUpdateRef.current >= 1000) {
        const fps = Math.round(
          (frameCountRef.current * 1000) / (now - lastFpsUpdateRef.current)
        );
        setPerformanceStats((prev) => ({ ...prev, fps }));

        if (fps < 30) {
          console.warn(`Low FPS: ${fps}`);
        }

        frameCountRef.current = 0;
        lastFpsUpdateRef.current = now;
      }
      rafId = requestAnimationFrame(updateFPS);
    };
    rafId = requestAnimationFrame(updateFPS);

    // Memory monitoring
    const updateMemory = () => {
      if ("memory" in performance) {
        const memInfo = (performance as any).memory;
        const memoryMB = Math.round(memInfo.usedJSHeapSize / 1024 / 1024);
        setPerformanceStats((prev) => ({
          ...prev,
          memoryUsage: memoryMB,
        }));

        if (memoryMB > 100) {
          console.warn(`High memory usage: ${memoryMB}MB`);
        }
      }
    };
    updateMemory();
    const memoryInterval = setInterval(updateMemory, 2000);

    return () => {
      cancelAnimationFrame(rafId);
      clearInterval(memoryInterval);
    };
  }, [showPerfOverlay]);

  // Convert Map to array for rendering, anchored to timeline when paused
  const canMessagesArray = useMemo(() => {
    if (timelineSource === "replay") {
      return Array.from(dataStore.getAllLatestAt(selectedTimeMs, "replay").entries());
    }

    if (timelineMode === "paused") {
      return Array.from(dataStore.getAllLatestAt(selectedTimeMs, "live").entries());
    }

    return Array.from(allLatestMessages.entries());
  }, [timelineSource, timelineMode, selectedTimeMs, allLatestMessages]);

  // Sorting Logic
  // =====================================================================

  // Update sort icon and close menu when sorting method changes
  useEffect(() => {
    setSortMenuOpen(false);

    switch (sortingMethod) {
      case "name":
        if (sortingFilter.current.prev == "name") {
          sortingFilter.current.name = 1 - sortingFilter.current.name;
        }
        sortingFilter.current.prev = "name";
        setCurrentSortIcon(
          sortingFilter.current.name == 0
            ? <ArrowDownAZ size={20} />
            : <ArrowUpZA size={20} />
        );
        break;
      case "category":
        if (sortingFilter.current.prev == "category") {
          sortingFilter.current.category = 1 - sortingFilter.current.category;
        }
        sortingFilter.current.prev = "category";
        setCurrentSortIcon(<Tag size={20} />);
        break;
      case "id":
        if (sortingFilter.current.prev == "id") {
          sortingFilter.current.id = 1 - sortingFilter.current.id;
        }
        sortingFilter.current.prev = "id";
        setCurrentSortIcon(
          sortingFilter.current.id == 0
            ? <ArrowDown01 size={20} />
            : <ArrowUp10 size={20} />
        );
        break;
    }
  }, [sortingMethod, tickUpdate]);

  // Sorts the filtered messages
  const filteredMsgs = useMemo(() => {
    const query = messageFilter.trim().toLowerCase();
    const base = query
      ? canMessagesArray.filter(([canId, sample]) => {
          if (sample.messageName.toLowerCase().includes(query) || canId.toLowerCase().includes(query)) return true;
          const numeric = Number(canId);
          return Number.isFinite(numeric) && numeric.toString(16).includes(query.replace(/^0x/, ""));
        })
      : [...canMessagesArray];
    switch (sortingMethod) {
      case "name": {
        if (sortingFilter.current.name == 0) {
          return base.sort((a, b) =>
            a[1].messageName.localeCompare(b[1].messageName)
          );
        } else {
          return base.sort((a, b) =>
            b[1].messageName.localeCompare(a[1].messageName)
          );
        }
      }
      case "category": {
        // The same groups as the Category column, in the order Settings lists them.
        const rank = (msgID: string) => getCategoryRank(determineCategory(msgID));
        const sorted = [...base].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]));
        return sortingFilter.current.category == 0 ? sorted : sorted.reverse();
      }
      case "id": {
        if (sortingFilter.current.id == 0) {
          return base.sort((a, b) =>
            a[0].localeCompare(b[0], undefined, {
              numeric: true,
            })
          );
        } else {
          return base.sort((a, b) =>
            b[0].localeCompare(a[0], undefined, {
              numeric: true,
            })
          );
        }
      }
      default:
        return base;
    }
  }, [canMessagesArray, sortingMethod, tickUpdate, messageFilter]);

  // View Mode & Tutorial Logic
  // =====================================================================

  // Persisting user view mode choice and tutorial check
  useEffect(() => {
    const savedView = localStorage.getItem("dash:viewMode");
    if (savedView == "cards" || savedView == "list") {
      setViewMode(savedView);
    }

    // Every device on a base station hotspot is a first visit, often just for a glance.
    const hasSeenTutorial = isViewerOnly() || localStorage.getItem("dash:tutorialSeen");
    if (!hasSeenTutorial) {
      // Small delay to let UI settle
      setTimeout(() => {
        setTourOpen(true);
        setCurrentTourStep(0);
      }, 500);
    }
  }, []);

  useEffect(() => {
    localStorage.setItem("dash:viewMode", viewMode);
  }, [viewMode]);

  const handleCloseTour = () => {
    setTourOpen(false);
    localStorage.setItem("dash:tutorialSeen", "true");
  };

  const handleStartTour = () => {
    setTourOpen(true);
    setCurrentTourStep(0);
  };

  // Plot Management Functions
  // =====================================================================
  // Cached per DBC, so this is cheap on every render.
  const dbcSignals = getActiveDbcSignals();
  const handleSignalClick = useCallback((
    msgID: string,
    signalName: string,
    messageName: string,
    unit: string,
    event: React.MouseEvent
  ) => {
    event.stopPropagation();
    setPlotControls({
      visible: true,
      signalInfo: { msgID, signalName, messageName, unit },
      position: { x: event.clientX, y: event.clientY },
    });

    // Advance tour if waiting for signal click
    if (tourOpen && currentTourStep === 2) {
      setCurrentTourStep(3);
    }
  }, [tourOpen, currentTourStep]);

  const handleNewPlot = (signalInfo: {
    msgID: string;
    signalName: string;
    messageName: string;
    unit: string;
  }) => {
    const newPlotId = String(nextPlotCounter(plots));
    setPlots([
      ...plots,
      {
        id: newPlotId,
        signals: [signalInfo],
      },
    ]);
    if (tab !== "plots") setPlotToast(`${signalInfo.signalName} is in a new plot`);

    // Advance tour if waiting for new plot creation
    if (tourOpen && currentTourStep === 3) {
      setCurrentTourStep(4);
    }
  };

  const handleAddToPlot = (
    plotId: string,
    signalInfo: {
      msgID: string;
      signalName: string;
      messageName: string;
      unit: string;
    }
  ) => {
    if (tab !== "plots") setPlotToast(`${signalInfo.signalName} is in plot ${plotId}`);
    setPlots((prevPlots) =>
      prevPlots.map((plot) => {
        if (plot.id === plotId) {
          // Check if signal already exists in this plot
          const exists = plot.signals.some(
            (s) => s.msgID === signalInfo.msgID && s.signalName === signalInfo.signalName
          );
          if (!exists) {
            return {
              ...plot,
              signals: [...plot.signals, signalInfo],
            };
          }
        }
        return plot;
      })
    );
  };

  const handleRemoveSignalFromPlot = (
    plotId: string,
    msgID: string,
    signalName: string
  ) => {
    setPlots((prevPlots) =>
      prevPlots
        .map((plot) => {
          if (plot.id === plotId) {
            return {
              ...plot,
              signals: plot.signals.filter(
                (s) => !(s.msgID === msgID && s.signalName === signalName)
              ),
            };
          }
          return plot;
        })
        .filter((plot) => plot.signals.length > 0)
    );
  };

  const handleClosePlot = (plotId: string) => {
    setPlots((prevPlots) => prevPlots.filter((plot) => plot.id !== plotId));
  };

  const handlePlotScale = (plotId: string, scale: PlotScale) => {
    setPlots((prevPlots) => prevPlots.map((plot) => (plot.id === plotId ? { ...plot, scale } : plot)));
  };

  // Trace Panel State
  // =====================================================================
  const [tracePanelFilter, setTracePanelFilter] = useState<string | null>(null);

  const handleTraceClick = useCallback((msgID: string) => {
    setTracePanelFilter(msgID);
  }, []);

  // Hoist tour target index lookup out of filteredMsgs.map() so it runs O(N) once per render instead of O(N^2)
  const { tourTargetIndex, tourSignalName } = useMemo(() => {
    const targetNumericId = 1031;
    const parseCanId = (id: string): number | null => {
      if (id.startsWith("0x") || id.startsWith("0X")) {
        const n = parseInt(id, 16);
        return Number.isNaN(n) ? null : n;
      }
      const n = Number(id);
      return Number.isNaN(n) ? null : n;
    };
    const foundIndex = filteredMsgs.findIndex(([id]) => parseCanId(id) === targetNumericId);
    return {
      tourTargetIndex: foundIndex !== -1 ? foundIndex : 0,
      tourSignalName: foundIndex !== -1 ? "M1_Thermistor1" : undefined,
    };
  }, [filteredMsgs]);

  const plotRefreshMs = plots.length <= 2 ? 100 : plots.length <= 6 ? 200 : 300;
  const sortLabel = sortingMethod === "category" ? "Category" : sortingMethod === "id" ? "ID" : "Name";

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Tour Guide Overlay */}
      <TourGuide
        steps={TOUR_STEPS}
        isOpen={tourOpen}
        onClose={handleCloseTour}
        currentStepIndex={currentTourStep}
        onStepChange={setCurrentTourStep}
      />

      <div className="px-3 md:px-4 pt-3 shrink-0">
        <TimelineBar plotLayouts={replayPlotLayoutsForExport} />
      </div>

      <div className="dash-tabs shrink-0 px-3 md:px-4">
        <div role="tablist" aria-label="Dashboard views" className="flex gap-1">
        {DASH_TABS.map((t) => (
          <button
            key={t.id}
            id={`dash-tab-${t.id}`}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`dash-tab ${tab === t.id ? "dash-tab-active" : ""}`}
            onClick={() => selectTab(t.id)}
            title={t.title}
          >
            {t.label}
            {t.id === "plots" && plots.length > 0 && <span className="dash-tab-count">{plots.length}</span>}
          </button>
        ))}
        </div>
        {/* Out of the way, but up for as long as the DBC is missing messages that arrive. */}
        <DbcMismatchAlert className="ml-auto self-center" />
      </div>

      <div className="flex-1 min-h-0 relative">
        {tab === "messages" && (
          <div className="h-full overflow-y-auto px-3 md:px-4 pt-3 pb-16">
            {/* Filter, sort and view */}
            <div className="flex items-center gap-2 mb-3">
              <label className="dash-filter flex-1 max-w-md">
                <Search size={14} className="shrink-0 opacity-60" />
                <input
                  type="search"
                  value={messageFilter}
                  onChange={(e) => setMessageFilter(e.target.value)}
                  placeholder="Filter messages: name or ID"
                  aria-label="Filter messages"
                  className="flex-1 min-w-0 bg-transparent outline-none"
                />
                {messageFilter && (
                  <button type="button" className="plot-icon-btn plot-icon-btn-sm" onClick={() => setMessageFilter("")} aria-label="Clear the filter">
                    <X size={12} />
                  </button>
                )}
              </label>
              <span className="tl-muted text-xs hidden sm:inline">
                {filteredMsgs.length} of {canMessagesArray.length}
              </span>
              <div className="ml-auto flex items-center gap-1">
                <div id="dash-sort-btn" className="relative">
                  <button
                    type="button"
                    onClick={() => setSortMenuOpen((o) => !o)}
                    className="tl-btn"
                    aria-expanded={sortMenuOpen}
                    title="Sort the messages"
                  >
                    {currentSortIcon}
                    <span className="hidden sm:inline">{sortLabel}</span>
                  </button>
                  {sortMenuOpen && (
                    <div className="tl-menu absolute right-0 top-full mt-1 z-40 w-36">
                      {([["name", "Name"], ["category", "Category"], ["id", "ID"]] as const).map(([method, label]) => (
                        <button
                          key={method}
                          type="button"
                          className={`tl-menu-item ${sortingMethod === method ? "font-bold" : ""}`}
                          onClick={() => {
                            setSortingMethod(method);
                            setTickUpdate(Date.now());
                          }}
                        >
                          {label}
                          {sortingMethod === method && <small>Click again to reverse</small>}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Cards need room; a phone always gets the list */}
                <div id="dash-view-toggle" className="hidden md:flex gap-1">
                  <button
                    type="button"
                    onClick={() => setViewMode("list")}
                    className={`tl-btn tl-btn-icon ${viewMode === "list" ? "tl-btn-selected" : ""}`}
                    aria-pressed={viewMode === "list"}
                    title="List"
                  >
                    <LayoutList size={16} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode("cards")}
                    className={`tl-btn tl-btn-icon ${viewMode === "cards" ? "tl-btn-selected" : ""}`}
                    aria-pressed={viewMode === "cards"}
                    title="Cards"
                  >
                    <LayoutGrid size={16} />
                  </button>
                </div>

                <button
                  id="dash-tour-start"
                  type="button"
                  onClick={handleStartTour}
                  className="tl-btn tl-btn-icon"
                  title="Start dashboard tour"
                  aria-label="Start dashboard tour"
                >
                  <HelpCircle size={16} />
                </button>
              </div>
            </div>

            <div id="dash-data-list">
              {/* Force list view on mobile, respect viewMode on desktop */}
              {viewMode === "cards" ? (
                <div className="block">
                  <div className="columns-2 gap-4">
                    {filteredMsgs.map(([canId, sample]) => {
                      const isUnknown = sample.messageName.startsWith("Unknown_CAN_");
                      const data = Object.entries(sample.data).map(
                        ([key, value]) => ({
                          [key]: `${value.sensorReading} ${value.unit}`,
                        })
                      );

                      return (
                        <div key={canId} className="mb-4 avoid-break">
                          <DataCard
                            key={canId}
                            msgID={canId}
                            name={sample.messageName}
                            data={
                              data.length > 0
                                ? data
                                : [
                                  {
                                    "No Data": isUnknown ? "not defined in DBC" : "Waiting for messages...",
                                  },
                                ]
                            }
                            lastUpdated={sample.timestamp}
                            rawData={sample.rawData}
                            onSignalClick={handleSignalClick}
                            onTraceClick={handleTraceClick}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : (
                // List view box
                <div className="w-100 h-fit rounded-sm bg-sidebar">
                  {/* Header - responsive to match DataRow */}
                  <div className="w-100 h-[40px] rounded-t-sm grid grid-cols-10 md:grid-cols-12 bg-data-module-bg text-white font-semibold text-sm shadow-md">
                    {/* Message ID column */}
                    <div className="col-span-2 md:col-span-1 flex justify-left items-center ps-3">
                      <button
                        onClick={() => {
                          setSortingMethod("id");
                          setTickUpdate(Date.now());
                        }}
                      >
                        Msg ID
                      </button>
                    </div>
                    {/* Message name column */}
                    <div className="col-span-4 flex justify-left items-center px-3">
                      <button
                        onClick={() => {
                          setSortingMethod("name");
                          setTickUpdate(Date.now());
                        }}
                      >
                        Message Name
                      </button>
                    </div>
                    {/* Category column */}
                    <div className="col-span-2 rounded-t-sm bg-data-textbox-bg flex justify-left items-center px-3">
                      <button
                        onClick={() => {
                          setSortingMethod("category");
                          setTickUpdate(Date.now());
                        }}
                      >
                        <span className="md:hidden">Cat</span>
                        <span className="hidden md:inline">Category</span>
                      </button>
                    </div>
                    {/* Data column - hidden on mobile */}
                    <div className="hidden md:flex col-span-3 justify-left items-center px-3">
                      Data
                    </div>
                    {/* Time column */}
                    <div className="col-span-2 flex justify-left items-center ps-3">
                      Freq
                    </div>
                  </div>

                  {/* Rows */}

                  {filteredMsgs.map(([canId, sample], i) => {
                    const isUnknown = sample.messageName.startsWith("Unknown_CAN_");
                    const data = Object.entries(sample.data).map(
                      ([key, value]) => ({
                        [key]: `${value.sensorReading} ${value.unit}`,
                      })
                    );

                    // Check if THIS row is the target
                    const isTarget = i === tourTargetIndex;

                    return (
                      <DataRow
                        key={canId}
                        msgID={canId}
                        name={sample.messageName}
                        data={
                          data.length > 0
                            ? data
                            : [
                              {
                                "No Data": isUnknown ? "not defined in DBC" : "Waiting for messages...",
                              },
                            ]
                        }
                        lastUpdated={sample.timestamp}
                        rawData={sample.rawData}
                        index={i}
                        onSignalClick={handleSignalClick}
                        onTraceClick={handleTraceClick}
                        isTourRow={tourOpen && isTarget}
                        tourSignal={tourSignalName}
                        initialOpen={(tourOpen && isTarget) || (shouldExpand && canId === highlightMsgID)}
                        isHighlighted={canId === highlightMsgID}
                      />
                    );
                  })}
                </div>
              )}
            </div>

          </div>
        )}

        {tab === "plots" && (
          <div className="h-full overflow-y-auto px-3 md:px-4 pt-3 pb-16">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 mb-2">
              <SignalSearchBox
                className="flex-1 min-w-[14rem] max-w-md"
                label="a new plot"
                placeholder="Plot a signal: name, message or CAN ID"
                signals={dbcSignals}
                onPick={(s) => handleNewPlot({ msgID: s.msgID, signalName: s.signalName, messageName: s.messageName, unit: s.unit })}
              />
              <label className="tl-text flex items-center gap-1.5 text-xs">
                Last
                <input
                  type="number"
                  min="1"
                  max="120"
                  defaultValue={plotTimeWindow / 1000}
                  key={plotTimeWindow}
                  onBlur={(e) => {
                    const seconds = Math.max(1, Math.min(120, Number(e.target.value) || 1));
                    e.target.value = String(seconds);
                    setPlotTimeWindow(seconds * 1000);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                  }}
                  className="tl-select w-14"
                  aria-label="Seconds shown"
                />
                s
              </label>
              <div className="flex items-center gap-1" role="group" aria-label="Plots across">
                <span className="tl-muted text-xs hidden sm:inline">Across</span>
                {[1, 2, 3].map((n) => (
                  <button
                    key={n}
                    type="button"
                    className={`tl-btn tl-btn-icon ${plotLayout.columns === n ? "tl-btn-selected" : ""}`}
                    aria-pressed={plotLayout.columns === n}
                    onClick={() => setPlotLayout((l) => ({ ...l, columns: n }))}
                    title={n === 1 ? "One plot across" : `Up to ${n} plots across on a wide screen`}
                  >
                    {n}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1" role="group" aria-label="Plot height">
                <span className="tl-muted text-xs hidden sm:inline">Height</span>
                {(Object.keys(PLOT_HEIGHTS) as PlotHeight[]).map((h) => (
                  <button
                    key={h}
                    type="button"
                    className={`tl-btn tl-btn-icon ${plotLayout.height === h ? "tl-btn-selected" : ""}`}
                    aria-pressed={plotLayout.height === h}
                    onClick={() => setPlotLayout((l) => ({ ...l, height: h }))}
                    title={`${PLOT_HEIGHTS[h]} px tall`}
                  >
                    {h}
                  </button>
                ))}
              </div>
            </div>
            {plotTimeWindow > 30000 && (
              <p className="text-amber-400 text-xs mb-2">Over 30 s, points are averaged into 100 ms steps.</p>
            )}

            {plots.length === 0 ? (
              <div className="tl-muted text-center mt-12 px-4 text-sm">
                <p className="tl-text mb-1">No plots yet</p>
                <p>Search for a signal above, or click a signal in Messages.</p>
                <p className="mt-1">Add more signals to a plot with its + button. Each kind of signal gets its own scale.</p>
              </div>
            ) : (
              <div className={`grid gap-2 ${PLOT_COLUMN_CLASSES[plotLayout.columns]}`}>
                {plots.map((plot) => (
                  <PlotManager
                    key={plot.id}
                    plotId={plot.id}
                    signals={plot.signals}
                    timeWindowMs={plotTimeWindow}
                    cursorTimeMs={selectedTimeMs}
                    isLive={timelineMode === "live"}
                    onRemoveSignal={(msgID, signalName) =>
                      handleRemoveSignalFromPlot(plot.id, msgID, signalName)
                    }
                    onClosePlot={() => handleClosePlot(plot.id)}
                    onAddSignal={(s) => handleAddToPlot(plot.id, s)}
                    dbcSignals={dbcSignals}
                    scale={plot.scale}
                    onScaleChange={(scale) => handlePlotScale(plot.id, scale)}
                    heightPx={PLOT_HEIGHTS[plotLayout.height]}
                    refreshMs={plotRefreshMs}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {tab === "trace" && (
          <div className="h-full pb-8">
            <Suspense fallback={null}>
              <Trace embedded />
            </Suspense>
          </div>
        )}
      </div>

      {plotToast && (
        <div className="tl-menu fixed bottom-12 right-4 z-40 flex items-center gap-3 px-3 py-2 text-sm" role="status">
          <span className="tl-text">{plotToast}</span>
          <button
            type="button"
            className="tl-btn"
            onClick={() => {
              setPlotToast(null);
              selectTab("plots");
            }}
          >
            Show plots
          </button>
        </div>
      )}

      {/* Trace Panel (mini, filtered) */}
      {tracePanelFilter !== null && (
        <TracePanel
          direction="all"
          filter={tracePanelFilter}
          onClose={() => setTracePanelFilter(null)}
          initialOffset={{ x: -(420 + 16), y: 0 }}
        />
      )}

      {/* Plot Controls Modal */}
      {
        plotControls.visible && plotControls.signalInfo && (
          <PlotControls
            signalInfo={plotControls.signalInfo}
            existingPlots={plots.map((p) => p.id)}
            position={plotControls.position}
            onNewPlot={handleNewPlot}
            onAddToPlot={handleAddToPlot}
            onClose={() =>
              setPlotControls({ visible: false, signalInfo: null, position: { x: 0, y: 0 } })
            }
          />
        )
      }

      {/* Bottom bar: Build version + Force update, and perf stats when overlay enabled */}
      <div className="fixed bottom-0 left-0 right-0 z-30 py-1.5 px-4 bg-data-textbox-bg/95 backdrop-blur text-gray-400 text-xs border-t border-white/10">
        <div className="flex justify-between items-center max-w-6xl mx-auto flex-wrap gap-2">
          <span title="Git commit this build is based on">
            Build: <code className="font-mono text-gray-300">{typeof __GIT_COMMIT__ !== "undefined" ? __GIT_COMMIT__ : "—"}</code>
          </span>
          {showPerfOverlay && (
            <div className="flex flex-wrap gap-2">
              <span>FPS: {performanceStats.fps}</span>
              <span className="hidden sm:inline">CAN: {dataStoreStats.totalMessages > 0 ? "Live" : "0"}</span>
              <span className="hidden md:inline">
                Mem: {performanceStats.memoryUsage}
                {typeof performanceStats.memoryUsage === "number" ? "MB" : ""}
              </span>
              <span className="hidden lg:inline">
                Store: {dataStoreStats.totalMessages} msgs, {dataStoreStats.totalSamples} samples
              </span>
              <span className="hidden lg:inline">Store Mem: {dataStoreStats.memoryEstimateMB}MB</span>
              {dataStoreStats.coldDurationMs > 0 && (
                <span className={`hidden xl:inline ${dataStoreStats.coldNearingLimit ? "text-amber-400" : ""}`}>
                  Cold: {Math.round(dataStoreStats.coldDurationMs / 60000)}m / {Math.round(dataStoreStats.coldSizeBytes / (1024 * 1024))}MB
                </span>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={async () => {
              if (!confirm("Clear PWA cache and reload to get the latest version?")) return;
              try {
                const regs = await navigator.serviceWorker?.getRegistrations?.() ?? [];
                for (const reg of regs) await reg.unregister();
                const names = await caches?.keys?.() ?? [];
                for (const name of names) await caches.delete(name);
              } catch (_) { /* ignore */ }
              window.location.reload();
            }}
            className="text-gray-400 hover:text-white underline cursor-pointer shrink-0"
          >
            Force update
          </button>
        </div>
      </div>
    </div>
  );
}

export default Dashboard;