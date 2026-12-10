/**
 * Accumulator Page
 * 
 * Full page layout for monitoring 5 accumulator modules during charging.
 * Features: Master Alert Panel, Charging Curve, and 5 Module Cards.
 */

import { useState } from 'react';
import {
  ModuleCard,
  MasterAlertPanel,
  ChargingCurve,
  getModuleIds,
  getAccumulatorLayout,
  AccumulatorProvider,
  getCellSignalInfo,
  type ModuleId,
} from '../components/accumulator';
import { BatteryStatus } from '../components/accumulator/BatteryStatus';
import DbcMismatchAlert from '../components/DbcMismatchAlert';
import DraggablePlot from '../components/DraggablePlot';
import { type PlotSignal } from '../components/PlotManager';
import { dataStore } from '../lib/DataStore';
import TourGuide, { type TourStep } from '../components/TourGuide';
import { HelpCircle } from 'lucide-react';

const TOUR_STEPS: TourStep[] = [
  {
    targetId: "accu-module-cards",
    title: "Module Grid",
    content: "Cells are clickable! Click any cell to open a detailed voltage plot in a floating window.",
    position: "right"
  },
  {
    targetId: "accu-chart-window",
    title: "Charging Curve",
    content: "This chart shows pack-wide trends. You can adjust the time window using the dropdown in the top right.",
    position: "left"
  },
  {
    targetId: "accu-delta-stat",
    title: "Cell Delta",
    content: "Clicking the Delta stat will highlight the two cells with the largest voltage difference in the grid below.",
    position: "right"
  }
];

/** E.g. "5 modules, 28 cells and 20 thermistors each, from the loaded DBC". */
function layoutSummary(): string {
  const { modules } = getAccumulatorLayout();
  if (modules.length === 0) return "";
  const describe = (counts: number[], what: string) => {
    const unique = [...new Set(counts)];
    return unique.length === 1 ? `${unique[0]} ${what}` : `${Math.min(...counts)}–${Math.max(...counts)} ${what}`;
  };
  const cells = describe(modules.map((m) => m.cells.length), "cells");
  const therms = describe(modules.map((m) => m.thermistors.length), "thermistors");
  return `${modules.length} modules, ${cells} and ${therms} each, from the loaded DBC`;
}

export default function Accumulator() {
  // Time window for charging curve (5 minutes default)
  const [chartTimeWindow, setChartTimeWindow] = useState(300000);

  // Plot modal state
  const [plotSignal, setPlotSignal] = useState<PlotSignal | null>(null);

  // Tour state
  const [tourOpen, setTourOpen] = useState(false);
  const [currentTourStep, setCurrentTourStep] = useState(0);

  const handleCellClick = (moduleId: ModuleId, cellIndex: number) => {
    const { msgId, signalName } = getCellSignalInfo(moduleId, cellIndex);

    // Try to get friendly message name from store, or construct one
    const latest = dataStore.getLatest(msgId);
    const messageName = latest?.messageName || `Module ${moduleId} Voltage`;

    setPlotSignal({
      msgID: msgId,
      signalName: signalName,
      messageName: messageName,
      unit: 'V'
    });
  };

  return (
    <AccumulatorProvider>
      <div className="h-full overflow-y-auto bg-sidebar">
        <div className="p-4 space-y-4 max-w-7xl mx-auto">
          {/* Header */}
          <div className="flex items-center gap-4">
            <h1 className="app-menu-title flex items-center gap-2">
              <span className="text-2xl leading-none">🔋</span>
              ACCUMULATOR
            </h1>
            <BatteryStatus />
            <button
              onClick={() => setTourOpen(true)}
              className="p-1.5 rounded-full bg-blue-600/20 text-blue-400 hover:bg-blue-600/30 hover:text-blue-300 transition-all border border-blue-500/30"
              title="Start accumulator tour"
              aria-label="Start accumulator tour"
            >
              <HelpCircle size={16} />
            </button>
            {/* The pack's messages are the likeliest to change with the BMS firmware. */}
            <DbcMismatchAlert className="ml-auto" />
          </div>

          {/* Alert Panel + Charging Curve in 2-column layout */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Master Alert Panel */}
            <MasterAlertPanel />

            {/* Charging Curve */}
            <div className="relative bg-data-module-bg rounded-lg border-2 border-gray-700 p-3">
              <ChargingCurve timeWindowMs={chartTimeWindow} />

              {/* Time window selector */}
              <div
                id="accu-chart-window"
                className="absolute top-3 right-3 flex items-center gap-2"
              >
                <span className="text-xs text-gray-400">Window:</span>
                <select
                  value={chartTimeWindow}
                  onChange={(e) => setChartTimeWindow(Number(e.target.value))}
                  className="bg-data-textbox-bg text-white text-xs rounded px-2 py-1 border border-gray-600"
                >
                  <option value={60000}>1 min</option>
                  <option value={300000}>5 min</option>
                  <option value={600000}>10 min</option>
                  <option value={1800000}>30 min</option>
                </select>
              </div>
            </div>
          </div>

          {getModuleIds().length === 0 && (
            <div className="rounded-lg border-[1px] border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
              The loaded DBC has no accumulator signals. Cells need names like <code>M1_Cell1</code> and
              thermistors like <code>M1_Therm1</code>.
            </div>
          )}

          {/* Module Cards Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {getModuleIds().map((moduleId, index) => (
              <ModuleCard
                key={moduleId}
                id={index === 0 ? "accu-module-cards" : undefined}
                moduleId={moduleId}
                initialOpen={true}
                onCellClick={handleCellClick}
              />
            ))}
          </div>

          {/* Info footer */}
          <div className="text-center text-gray-500 text-xs py-4">
            <p>{layoutSummary()}</p>
            <p className="mt-1">
              Alert thresholds: Voltage diff &gt;0.2V | Temp &gt;55°C | Module imbalance &gt;0.5V | Low cell &lt;3.0V
            </p>
          </div>
        </div>


        {/* Cell Plot Window (Draggable) */}
        <DraggablePlot
          isOpen={!!plotSignal}
          onClose={() => setPlotSignal(null)}
          signalInfo={plotSignal}
        />

        <TourGuide
          steps={TOUR_STEPS}
          isOpen={tourOpen}
          onClose={() => setTourOpen(false)}
          currentStepIndex={currentTourStep}
          onStepChange={setCurrentTourStep}
        />
      </div>
    </AccumulatorProvider >
  );
}
