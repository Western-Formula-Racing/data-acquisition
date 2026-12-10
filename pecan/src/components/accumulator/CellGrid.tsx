/**
 * CellGrid Component
 * 
 * Displays a module's cell voltages, as many as the DBC has, as a color-coded heatmap grid.
 * Each cell shows voltage value with color ranging from green (nominal) to red (out of range).
 * Updates at 1Hz to reduce power consumption, showing 1s min/max in tooltip.
 */

import { useMemo, useState, useEffect, useRef } from 'react';
import { dataStore } from '../../lib/DataStore';
import { readLatest } from '../../lib/cursorRead';
import { useTimelineCursor } from '../../context/TimelineContext';
import { useAccumulatorContext } from './AccumulatorContext';
import {
    type ModuleId,
    cellCount,
    getCellSignalInfo,
    getVoltageColor,
    ALERT_THRESHOLDS,
} from './AccumulatorTypes';

interface CellGridProps {
    moduleId: ModuleId;
    onCellClick?: (moduleId: ModuleId, cellIndex: number) => void;
}

interface CellStats {
    current: number | null;
    min: number | null;
    max: number | null;
}

// Individual cell component with 1s throttled updates and highlight support
function Cell({ moduleId, cellIndex, stats, onClick }: {
    moduleId: ModuleId;
    cellIndex: number;
    stats: CellStats;
    onClick?: () => void;
}) {
    const { highlightTargets } = useAccumulatorContext();
    const cellRef = useRef<HTMLDivElement>(null);
    const { signalName } = getCellSignalInfo(moduleId, cellIndex);

    const { current, min, max } = stats;
    const bgColor = getVoltageColor(current);

    const isWarning = current !== null && (
        current < ALERT_THRESHOLDS.lowVoltage.warning ||
        current > ALERT_THRESHOLDS.nominalVoltage.max
    );

    const isCritical = current !== null && (
        current < ALERT_THRESHOLDS.lowVoltage.critical ||
        current < ALERT_THRESHOLDS.nominalVoltage.min
    );

    // Check if this cell is highlighted
    const isHighlighted = highlightTargets.some(t =>
        t.type === 'cell' && t.moduleId === moduleId && t.index === cellIndex
    );

    // Scroll into view when highlighted
    useEffect(() => {
        if (isHighlighted && cellRef.current) {
            cellRef.current.scrollIntoView({
                behavior: 'smooth',
                block: 'center',
                inline: 'center'
            });
        }
    }, [isHighlighted]);

    // Tooltip with 1s min/max range
    const range = min !== null && max !== null
        ? `${min.toFixed(3)}V - ${max.toFixed(3)}V`
        : 'No data';

    return (
        <div
            ref={cellRef}
            className={`
        relative flex items-center justify-center
        rounded-sm text-xs font-mono font-semibold
        cursor-pointer transition-all duration-300
        ${isHighlighted ? 'z-10 shadow-lg scale-105' : 'hover:scale-105 hover:z-10 hover:shadow-md'}
        ${!isHighlighted && isCritical ? 'animate-alert-pulse' : !isHighlighted && isWarning ? 'animate-warning-pulse' : ''}
      `}
            onClick={onClick}
            style={{
                backgroundColor: isHighlighted ? 'var(--color-text-primary)' : bgColor,
                color: isHighlighted ? 'var(--color-background)' : 'var(--color-text-primary)'
            }}
            title={`${signalName}\nCurrent: ${current !== null ? `${current.toFixed(3)}V` : '--'}\n1s range: ${range}`}
        >
            <span className={`drop-shadow-md text-xs ${isHighlighted ? 'text-[var(--color-background)]' : 'text-[var(--color-text-primary)]'}`}>
                {current !== null ? current.toFixed(3) : '---'}
            </span>
        </div>
    );
}

// Hook to get all cell stats with 1s throttled updates
function useCellStats(moduleId: ModuleId): Map<number, CellStats> {
    const { mode, selectedTimeMs: cursorTimeMs } = useTimelineCursor();
    // Live, the cursor moves with every new sample, which restarted this effect before its
    // 1 s timer could fire. Only a paused cursor matters here.
    const selectedTimeMs = mode === "paused" ? cursorTimeMs : 0;
    const [cellStats, setCellStats] = useState<Map<number, CellStats>>(new Map());
    const statsAccumulator = useRef<Map<number, number[]>>(new Map());

    useEffect(() => {
        // Paused/scrubbing: read each cell at the cursor. There is no live window
        // to accumulate, so min/max collapse to the value at the cursor.
        if (mode === "paused") {
            const cursorStats = new Map<number, CellStats>();
            for (let i = 1; i <= cellCount(moduleId); i++) {
                const { msgId, signalName } = getCellSignalInfo(moduleId, i);
                const latest = readLatest(msgId, mode, selectedTimeMs);
                const current = latest?.data[signalName]?.sensorReading ?? null;
                cursorStats.set(i, { current, min: current, max: current });
            }
            statsAccumulator.current.clear();
            setCellStats(cursorStats);
            return;
        }

        // Update stats every 1 second
        const interval = setInterval(() => {
            const newStats = new Map<number, CellStats>();

            for (let i = 1; i <= cellCount(moduleId); i++) {
                const { msgId, signalName } = getCellSignalInfo(moduleId, i);
                const latest = dataStore.getLatest(msgId);
                const current = latest?.data[signalName]?.sensorReading ?? null;

                // Get accumulated readings for min/max
                const accumulated = statsAccumulator.current.get(i) || [];
                if (current !== null) {
                    accumulated.push(current);
                }

                const min = accumulated.length > 0 ? Math.min(...accumulated) : null;
                const max = accumulated.length > 0 ? Math.max(...accumulated) : null;

                newStats.set(i, { current, min, max });

                // Reset accumulator for next second
                statsAccumulator.current.set(i, current !== null ? [current] : []);
            }

            setCellStats(newStats);
        }, 1000);

        // Also accumulate samples between updates
        const unsubscribe = dataStore.subscribe((updatedMsgId) => {
            if (!updatedMsgId) return;

            for (let i = 1; i <= cellCount(moduleId); i++) {
                const { msgId, signalName } = getCellSignalInfo(moduleId, i);
                if (msgId === updatedMsgId) {
                    const latest = dataStore.getLatest(msgId);
                    const value = latest?.data[signalName]?.sensorReading;
                    if (value !== undefined) {
                        const accumulated = statsAccumulator.current.get(i) || [];
                        accumulated.push(value);
                        statsAccumulator.current.set(i, accumulated);
                    }
                }
            }
        });

        return () => {
            clearInterval(interval);
            unsubscribe();
        };
    }, [moduleId, mode, selectedTimeMs]);

    return cellStats;
}

export default function CellGrid({ moduleId, onCellClick }: CellGridProps) {
    const count = cellCount(moduleId);
    const cellIndices = useMemo(() =>
        Array.from({ length: count }, (_, i) => i + 1),
        [count]
    );
    // Five across for the usual 20 cells; wider for more, keeping cells about square.
    const columns = count <= 20 ? 5 : Math.ceil(count / 4);
    const rows = Math.max(1, Math.ceil(count / columns));

    const cellStats = useCellStats(moduleId);

    return (
        <div
            className="grid gap-1 w-full"
            style={{
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
                aspectRatio: `${columns} / ${rows * 0.75}`,
            }}
        >
            {cellIndices.map((cellIndex) => (
                <Cell
                    key={cellIndex}
                    moduleId={moduleId}
                    cellIndex={cellIndex}
                    stats={cellStats.get(cellIndex) || { current: null, min: null, max: null }}
                    onClick={() => onCellClick?.(moduleId, cellIndex)}
                />
            ))}
        </div>
    );
}
