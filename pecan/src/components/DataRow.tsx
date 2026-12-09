import { memo, useState, useMemo, useEffect } from "react";
import { ChartLine } from "lucide-react";
import { determineCategory, getCategoryColor, useCategoriesVersion } from "../config/categories";
import { useIntersectionObserver } from "../utils/useIntersectionObserver";
import { dataStore, formatRate } from "../lib/DataStore";
import { useTimelineCursor } from "../context/TimelineContext";

const CAN_STD_MAX = 0x7FF;

function formatMsgId(msgID: string): string {
    const n = msgID.startsWith("0x") || msgID.startsWith("0X")
        ? parseInt(msgID, 16)
        : parseInt(msgID, 10);
    if (isNaN(n)) return msgID;
    if (n <= CAN_STD_MAX) {
        return `${n} (0x${n.toString(16).toUpperCase().padStart(3, "0")})`;
    }
    return `0x${n.toString(16).toUpperCase().padStart(8, "0")} (${n})`;
}

interface DataRowProps {
    msgID: string;
    name: string;
    category?: string;
    data?: Record<string, string>[];
    rawData: string;
    lastUpdated: number;
    index: number; // for alternating row colors
    initialOpen?: boolean;
    isTourRow?: boolean;
    isHighlighted?: boolean;
    tourSignal?: string;
    onSignalClick?: (
        msgID: string,
        signalName: string,
        messageName: string,
        unit: string,
        event: React.MouseEvent
    ) => void;
    onTraceClick?: (msgID: string) => void;
}

function DataRowComponent({ msgID, name, category, data, rawData, index, initialOpen = false, isTourRow = false, isHighlighted = false, tourSignal, onSignalClick, onTraceClick }: Readonly<DataRowProps>) {
    const { mode, selectedTimeMs } = useTimelineCursor();

    const [, setCurrentTime] = useState(Date.now());
    const [ref, isIntersecting] = useIntersectionObserver('200px'); // Pre-load slightly offscreen

    useEffect(() => {
        if (!isIntersecting || mode !== "live") return;

        const interval = setInterval(() => setCurrentTime(Date.now()), 500);
        return () => clearInterval(interval);
    }, [isIntersecting, mode]);

    // The tick above re-renders this every half second while live.
    const rate = dataStore.getRate(msgID, mode === "paused" ? selectedTimeMs : undefined);

    // Re-renders when the categories are edited in Settings.
    useCategoriesVersion();
    const computedCategory = determineCategory(msgID, category);

    const categoryColor = getCategoryColor(computedCategory);

    // Alternating row background 
    const rowBg = index % 2 === 0 ? "bg-sidebar" : "bg-data-module-bg";

    const [open, setOpen] = useState(initialOpen);

    useEffect(() => {
        // Only auto-open if it's the tour row
        if (isTourRow && initialOpen) {
            setOpen(true);
        }
    }, [initialOpen, isTourRow]);

    useEffect(() => {
        if (isHighlighted && ref.current) {
            // Slight timeout to ensure row expansion has started before scrolling
            setTimeout(() => {
                ref.current?.scrollIntoView({ behavior: "smooth", block: "center" });
            }, 100);
        }
    }, [isHighlighted, ref]);

    const rows = useMemo(() => {
        if (!data || !data.length) return [] as [string, string][];
        return data.map((obj) => {
            const [label, value] = Object.entries(obj)[0] ?? ["", ""];
            return [String(label), String(value)] as [string, string];
        });
    }, [data]);

    const isUnknown = name.startsWith("Unknown_CAN_");

    const toggle = () => setOpen((v) => !v);

    return (
        <div className="w-full" ref={ref}>
            <div
                role="button"
                tabIndex={0}
                aria-expanded={open}
                onClick={toggle}
                id={isTourRow ? "tour-row-header" : undefined}
                className={`grid grid-cols-10 md:grid-cols-12 text-white text-sm h-[50px] ${rowBg} cursor-pointer transition hover:bg-data-textbox-bg/50 ${isHighlighted ? "animate-flash-highlight" : ""}`}
            >

                {/* Msg ID column */}
                {/* min-w-0 and wrapping: IDs like __car_link would otherwise run into the name. */}
                <div className="col-span-2 md:col-span-1 flex justify-left items-center ps-3 text-xs font-mono min-w-0 [overflow-wrap:anywhere]">
                    {formatMsgId(msgID)}
                </div>

                {/* Message name column */}
                <div className="col-span-4 md:col-span-4 flex items-center px-3 gap-2 overflow-hidden">
                    <span className="truncate flex-1">
                        {isUnknown ? (
                            <div className="flex items-center gap-2">
                                <span className="px-2 py-0.5 text-[11px] font-bold text-white bg-rose-600 rounded" title="Not defined in DBC">
                                    UNKNOWN
                                </span>
                                <span className="text-sidebarfg opacity-80 text-sm font-mono">{formatMsgId(msgID)}</span>
                            </div>
                        ) : (
                            name
                        )}
                    </span>
                    <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); onTraceClick?.(msgID); }}
                        className="shrink-0 flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold bg-purple-500/15 text-purple-300 hover:bg-purple-500/30 transition-colors whitespace-nowrap"
                        title="View in CAN Trace panel"
                    >
                        ↗
                    </button>
                </div>

                {/* Category column with coloured background */}
                <div className={`col-span-2 flex justify-left items-center px-3 font-bold text-xs ${categoryColor}`}>
                    {computedCategory}
                </div>

                {/* Data column - Hidden on mobile */}
                <div className="hidden md:flex col-span-3 justify-left items-center px-3 truncate">
                    {rawData}
                </div>

                {/* Time column */}
                <div className="col-span-2 flex justify-left items-center ps-3">
                    {rate.stopped ? (
                        <span className="text-orange-500 font-bold animate-pulse">STOPPED</span>
                    ) : (
                        formatRate(rate.hz)
                    )}
                </div>
            </div>

            <div
                className={[
                    "overflow-hidden transition-[max-height,opacity] duration-300 ease-in-out",
                    `${rowBg}`,
                    open ? "max-h-[800px] opacity-100" : "max-h-0 opacity-0 pointer-events-none",
                ].join(" ")}
            >
                {/* Inner panel */}
                <div className="rounded-lg p-2">
                    {/* Two-column grid of label/value rows */}
                    <div className="grid grid-cols-5 border-3 border-data-textbox-bg">
                        <div className="col-span-2">
                            <div className="w-full text-white text-sm font-semibold py-2 px-3 text-left border-b-3 border-data-textbox-bg bg-data-textbox-bg/50">
                                Sensor
                            </div>
                        </div>
                        <div className="col-span-3">
                            <div className="w-full text-white text-sm font-semibold py-2 px-3 text-left border-b-3 border-l-3 border-data-textbox-bg bg-data-textbox-bg/50">
                                Value
                            </div>
                        </div>
                        {rows.map(([label, value], idx) => {
                            // Extract unit from value (e.g., "123.45 V" -> "V")
                            const parts = value.split(" ");
                            const unit = parts.length > 1 ? parts.slice(1).join(" ") : "";

                            return (
                                <div
                                    key={`${label}-${idx}`}
                                    className="group col-span-5 grid grid-cols-5 cursor-pointer hover:bg-data-textbox-bg/30"
                                    title={`Plot ${label}`}
                                    onClick={(e) => onSignalClick?.(msgID, label, name, unit, e)}
                                >
                                    <div className="col-span-2 flex items-center">
                                        <div
                                            id={isTourRow && (tourSignal ? label === tourSignal : idx === 0) ? "tour-signal-label" : undefined}
                                            className="flex-1 min-w-0 text-white text-sm font-semibold py-2 px-3 text-left break-words"
                                        >
                                            {label}
                                        </div>
                                        {onSignalClick && (
                                            <ChartLine aria-hidden className="w-4 h-4 mr-2 shrink-0 text-sidebarfg/40 group-hover:text-sky-400" />
                                        )}
                                    </div>
                                    <div className="col-span-3 border-l-3 border-data-textbox-bg overflow-hidden">
                                        <div className="w-full text-white text-sm font-semibold py-2 px-3 text-left truncate">
                                            {value}
                                        </div>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            </div>
        </div>
    );
}

const DataRow = memo(DataRowComponent, (prev, next) => {
    return (
        prev.msgID === next.msgID &&
        prev.lastUpdated === next.lastUpdated &&
        prev.rawData === next.rawData &&
        prev.name === next.name &&
        prev.category === next.category &&
        prev.index === next.index &&
        prev.initialOpen === next.initialOpen &&
        prev.isTourRow === next.isTourRow &&
        prev.isHighlighted === next.isHighlighted &&
        prev.tourSignal === next.tourSignal &&
        prev.onSignalClick === next.onSignalClick &&
        prev.onTraceClick === next.onTraceClick
    );
});

export default DataRow;
