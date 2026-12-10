/**
 * Accumulator types, layout and alert thresholds.
 *
 * The layout comes from the loaded DBC, by signal name, so it follows the BMS boards:
 * cells named like M1_Cell1 or M1_Cell1_Voltage, thermistors like M1_Therm1 or
 * M1_Thermistor1. The older TORCH boards and the current MOBO boards both fit.
 */

import { getActiveDbcSignals, type DbcSignalRef } from '../../utils/canProcessor';

/** A module's name as the DBC writes it, e.g. "M1". */
export type ModuleId = string;

export interface SignalLocation {
    msgId: string;
    signalName: string;
}

export interface ModuleLayout {
    id: ModuleId;
    /** By cell number; cells[0] is cell 1. Gaps in the DBC's numbering are null. */
    cells: Array<SignalLocation | null>;
    thermistors: Array<SignalLocation | null>;
}

export interface AccumulatorLayout {
    modules: ModuleLayout[];
    /** Pack-wide temperatures the BMS works out itself, where the DBC has them. */
    packMaxTemp: SignalLocation | null;
    packMinTemp: SignalLocation | null;
}

const CELL_PATTERN = /^M(\d+)_Cell(\d+)(?:_Voltage)?$/i;
const THERMISTOR_PATTERN = /^M(\d+)_(?:Thermistor|Therm)(\d+)$/i;
const PACK_MAX_TEMP_PATTERN = /^(?:Pack_?)?Max_?Temp(?:erature)?$/i;
const PACK_MIN_TEMP_PATTERN = /^(?:Pack_?)?Min_?Temp(?:erature)?$/i;

/** Works out the modules, cells and thermistors from a DBC's signal list. */
export function accumulatorLayoutFrom(signals: ReadonlyArray<DbcSignalRef>): AccumulatorLayout {
    const modules = new Map<number, { cells: Map<number, SignalLocation>; thermistors: Map<number, SignalLocation> }>();
    const moduleOf = (n: number) => {
        let m = modules.get(n);
        if (!m) modules.set(n, (m = { cells: new Map(), thermistors: new Map() }));
        return m;
    };
    let packMaxTemp: SignalLocation | null = null;
    let packMinTemp: SignalLocation | null = null;
    for (const signal of signals) {
        const location = { msgId: signal.msgID, signalName: signal.signalName };
        const cell = CELL_PATTERN.exec(signal.signalName);
        if (cell) {
            moduleOf(Number(cell[1])).cells.set(Number(cell[2]), location);
            continue;
        }
        const therm = THERMISTOR_PATTERN.exec(signal.signalName);
        if (therm) {
            moduleOf(Number(therm[1])).thermistors.set(Number(therm[2]), location);
            continue;
        }
        if (!packMaxTemp && PACK_MAX_TEMP_PATTERN.test(signal.signalName)) packMaxTemp = location;
        else if (!packMinTemp && PACK_MIN_TEMP_PATTERN.test(signal.signalName)) packMinTemp = location;
    }
    const byNumber = (map: Map<number, SignalLocation>) => {
        const count = map.size === 0 ? 0 : Math.max(...map.keys());
        return Array.from({ length: count }, (_, i) => map.get(i + 1) ?? null);
    };
    return {
        modules: [...modules.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([n, m]) => ({ id: `M${n}`, cells: byNumber(m.cells), thermistors: byNumber(m.thermistors) })),
        packMaxTemp,
        packMinTemp,
    };
}

let layoutSignals: ReadonlyArray<DbcSignalRef> | null = null;
let layout: AccumulatorLayout = { modules: [], packMaxTemp: null, packMinTemp: null };

/** The layout for the loaded DBC, worked out again only when the DBC changes. */
export function getAccumulatorLayout(): AccumulatorLayout {
    const signals = getActiveDbcSignals();
    if (signals !== layoutSignals) {
        layoutSignals = signals;
        layout = accumulatorLayoutFrom(signals);
    }
    return layout;
}

export function getModuleIds(): ModuleId[] {
    return getAccumulatorLayout().modules.map((m) => m.id);
}

function moduleLayout(moduleId: ModuleId): ModuleLayout | undefined {
    return getAccumulatorLayout().modules.find((m) => m.id === moduleId);
}

export function cellCount(moduleId: ModuleId): number {
    return moduleLayout(moduleId)?.cells.length ?? 0;
}

export function thermistorCount(moduleId: ModuleId): number {
    return moduleLayout(moduleId)?.thermistors.length ?? 0;
}

// A cell the DBC skips gets an empty message ID, which never has data.
const MISSING = (signalName: string): SignalLocation => ({ msgId: '', signalName });

/** Where a cell's voltage is, by module and cell number (from 1). */
export function getCellSignalInfo(moduleId: ModuleId, cellIndex: number): SignalLocation {
    return moduleLayout(moduleId)?.cells[cellIndex - 1] ?? MISSING(`${moduleId}_Cell${cellIndex}`);
}

/** Where a thermistor's reading is, by module and thermistor number (from 1). */
export function getThermistorSignalInfo(moduleId: ModuleId, thermistorIndex: number): SignalLocation {
    return moduleLayout(moduleId)?.thermistors[thermistorIndex - 1] ?? MISSING(`${moduleId}_Therm${thermistorIndex}`);
}

// Alert thresholds (configurable defaults)
export const ALERT_THRESHOLDS = {
    // Cell voltage difference between any two cells
    voltageDiff: {
        warning: 0.1,  // V
        critical: 0.2, // V
    },
    // Maximum temperature
    overTemp: {
        warning: 45,   // °C
        critical: 55,  // °C
    },
    // Module-to-module average voltage difference
    moduleImbalance: {
        warning: 0.3,  // V
        critical: 0.5, // V
    },
    // Minimum cell voltage
    lowVoltage: {
        warning: 3.2,  // V
        critical: 3.0, // V
    },
    // Nominal voltage range for heatmap coloring
    nominalVoltage: {
        min: 3.0,      // V (red)
        nominal: 3.6,  // V (green)
        max: 4.2,      // V (red)
    },
} as const;

// Alert status levels
export type AlertLevel = 'normal' | 'warning' | 'critical';

export interface AlertState {
    level: AlertLevel;
    message?: string;
    affectedSensors?: string[];
}

export interface ModuleStats {
    moduleId: ModuleId;
    avgVoltage: number | null;
    minVoltage: number | null;
    maxVoltage: number | null;
    voltageDiff: number | null;
    avgTemp: number | null;
    maxTemp: number | null;
    cellCount: number;
    thermistorCount: number;
    hasData: boolean;
}

// Color utilities for heatmaps
export function getVoltageColor(voltage: number | null): string {
    if (voltage === null) return '#4a4a5e'; // Gray for no data

    const { min, nominal, max } = ALERT_THRESHOLDS.nominalVoltage;

    if (voltage < min || voltage > max) {
        return '#ef4444'; // Red - out of range
    }

    if (voltage < ALERT_THRESHOLDS.lowVoltage.warning) {
        return '#f97316'; // Orange - low warning
    }

    // Green gradient based on how close to nominal
    const deviation = Math.abs(voltage - nominal);
    const maxDeviation = Math.max(nominal - min, max - nominal);
    const normalized = 1 - (deviation / maxDeviation);

    // Interpolate from yellow to green
    const r = Math.round(34 + (1 - normalized) * 200);
    const g = Math.round(197 + (1 - normalized) * (-100));
    const b = 94;

    return `rgb(${r}, ${g}, ${b})`;
}

export function getTemperatureColor(temp: number | null): string {
    if (temp === null) return '#4a4a5e'; // Gray for no data

    const { warning, critical } = ALERT_THRESHOLDS.overTemp;

    if (temp >= critical) {
        return '#ef4444'; // Red - critical
    }

    if (temp >= warning) {
        return '#f97316'; // Orange - warning
    }

    if (temp >= warning - 10) {
        return '#eab308'; // Yellow - approaching warning
    }

    return '#22c55e'; // Green - normal
}

export function getAlertLevelColor(level: AlertLevel): string {
    switch (level) {
        case 'critical': return '#ef4444';
        case 'warning': return '#f59e0b';
        case 'normal': return '#22c55e';
    }
}
