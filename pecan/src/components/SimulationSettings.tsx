import { useEffect, useState } from "react";
import { Play, Square, Upload } from "lucide-react";
import { Button } from "./Button";
import {
  SIMULATION_SPEEDS,
  formatClock,
  setSimulationSpeed,
  startSimulation,
  stopSimulation,
  useSimulation,
} from "../lib/simulator";

interface DevLog {
  name: string;
  size: number;
}

/** Logs the dev server offers from PECAN_DEV_LOG_DIR. Production builds never ask. */
function useDevLogs(): DevLog[] {
  const [logs, setLogs] = useState<DevLog[]>([]);
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    fetch("/__dev/logs", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : []))
      .then((list) => setLogs(Array.isArray(list) ? list : []))
      .catch(() => setLogs([]));
  }, []);
  return logs;
}

/** Settings → General: play a CAN log on this device in place of the car. */
export function SimulationSettings() {
  const sim = useSimulation();
  const devLogs = useDevLogs();
  const [downloading, setDownloading] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const busy = sim.status === "loading" || downloading !== null;

  const handleFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) void startSimulation(file);
  };

  const playDevLog = async (name: string) => {
    setDownloading(name);
    setDownloadError(null);
    try {
      const res = await fetch(`/__dev/logs/${encodeURIComponent(name)}`);
      if (!res.ok) throw new Error(`the dev server answered ${res.status}`);
      await startSimulation(new File([await res.blob()], name));
    } catch (error) {
      setDownloadError(`Couldn't get ${name}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setDownloading(null);
    }
  };

  return (
    <div className="flex flex-col w-full rounded-lg text-white bg-option gap-3 px-4 py-3">
      <div className="flex flex-col">
        <span className="text-sm font-medium">Simulated data</span>
        <span className="text-xs text-gray-400">
          Plays a CAN log on this device as if it were the car, on a loop, for working without one. The live feed is
          ignored until you stop. Other devices aren't affected.
        </span>
      </div>

      {sim.status !== "off" && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-zinc-800/70 border-[1px] border-sky-500/40 px-3 py-2 text-sm">
          <div className="min-w-0">
            <div className="font-semibold break-all">{sim.fileName}</div>
            <div className="text-xs text-gray-400 font-footer">
              {sim.status === "loading"
                ? "Reading the log…"
                : `Playing · ${formatClock(sim.positionMs)} / ${formatClock(sim.durationMs)}`}
            </div>
          </div>
          <Button variant="secondary" onClick={stopSimulation} className="gap-1.5">
            <Square className="w-4 h-4" /> Stop
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <input
          id="simulation-file"
          className="sr-only"
          type="file"
          accept=".csv,.blf,.pecan,.json"
          onChange={handleFile}
          disabled={busy}
        />
        {/* Bootstrap makes labels inline-block, which would stack the icon above the text. */}
        <Button
          as="label"
          htmlFor="simulation-file"
          className={`gap-1.5 m-0 ${busy ? "opacity-50 pointer-events-none" : ""}`}
          style={{ display: "inline-flex" }}
        >
          <Upload className="w-4 h-4" /> Play a log from this device
        </Button>
        <div className="flex items-center gap-2 text-sm">
          <span className="text-gray-400">Speed</span>
          <select
            className="bg-zinc-800 text-white px-2 py-1 text-sm rounded border border-gray-600 focus:border-blue-500 outline-none h-9"
            value={sim.speed}
            onChange={(e) => setSimulationSpeed(Number(e.target.value))}
            aria-label="Simulation speed"
          >
            {SIMULATION_SPEEDS.map((speed) => (
              <option key={speed} value={speed}>
                {speed}×
              </option>
            ))}
          </select>
        </div>
      </div>
      <span className="text-xs text-gray-400">Takes the car's CSV logs, .blf and .pecan files.</span>

      {devLogs.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-gray-400">Logs on the dev server</span>
          {devLogs.map((log) => (
            <div
              key={log.name}
              className="flex items-center justify-between gap-2 rounded-md bg-zinc-800/70 border-[1px] border-gray-700 px-3 py-1.5 text-sm"
            >
              <span className="min-w-0 break-all">
                {log.name}
                <span className="ml-2 text-xs text-gray-400">{(log.size / 1024 / 1024).toFixed(1)} MB</span>
              </span>
              <Button
                variant="secondary"
                onClick={() => void playDevLog(log.name)}
                disabled={busy}
                className="gap-1.5 shrink-0"
              >
                <Play className="w-4 h-4" /> {downloading === log.name ? "Downloading…" : "Play"}
              </Button>
            </div>
          ))}
        </div>
      )}

      {(sim.error || downloadError) && <div className="text-sm text-rose-400">{sim.error ?? downloadError}</div>}
    </div>
  );
}

/** Shown on every page while a simulation plays, so nobody takes it for the car. */
export function SimulationBadge() {
  const sim = useSimulation();
  if (sim.status === "off") return null;
  return (
    <div
      role="status"
      className="fixed top-2 left-1/2 -translate-x-1/2 z-[60] flex items-center gap-2 rounded-full bg-sky-600/90 backdrop-blur-sm pl-3 pr-1 py-1 text-xs font-semibold text-white shadow-lg max-w-[60vw]"
    >
      <span className="truncate">
        Simulated
        {/* Narrower than this, it would sit on the buttons at the top right of System Link's video. */}
        <span className="hidden lg:inline font-normal">
          {" · "}
          {sim.status === "loading" ? `Reading ${sim.fileName}…` : `${sim.fileName} · ${formatClock(sim.positionMs)}`}
        </span>
      </span>
      <button
        type="button"
        onClick={stopSimulation}
        className="shrink-0 bg-white/20 hover:bg-white/30 px-2 py-0.5 cursor-pointer"
        style={{ borderRadius: 9999 }}
      >
        Stop
      </button>
    </div>
  );
}
