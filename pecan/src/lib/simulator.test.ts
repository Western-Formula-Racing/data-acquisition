import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplayFrame } from "../types/replay";

const { ws, store, parse } = vi.hoisted(() => {
  let simulating = false;
  return {
    ws: {
      injectSimulated: vi.fn(async (message: unknown) => {
        void message;
      }),
      setSimulating: vi.fn((on: boolean) => {
        simulating = on;
      }),
      isSimulating: () => simulating,
    },
    store: { clear: vi.fn() },
    parse: vi.fn(),
  };
});
vi.mock("../services/WebSocketService", () => ({ webSocketService: ws }));
vi.mock("./DataStore", () => ({ dataStore: store }));
vi.mock("../utils/replayParser", () => ({ parseReplayFile: parse }));

import {
  dueRange,
  formatClock,
  getSimulation,
  hexToBytes,
  setSimulationSpeed,
  startSimulation,
  stopSimulation,
} from "./simulator";

const frame = (tRelMs: number, canId: number, dataHex: string): ReplayFrame => ({
  tRelMs,
  canId,
  dataHex,
  dlc: dataHex.length / 2,
  isExtended: false,
  direction: "rx",
});

/** The CAN IDs of each batch sent so far. */
function batches(): number[][] {
  return ws.injectSimulated.mock.calls
    .map(([message]) => message as { type: string; messages?: { canId: number }[] })
    .filter((message) => message.type === "can_data")
    .map((message) => message.messages!.map((m) => m.canId));
}

describe("dueRange", () => {
  const times = [0, 100, 200, 300, 5000];

  it("takes every frame up to now, continuing from the last one sent", () => {
    expect(dueRange(times, 0, 150, 1000)).toEqual({ start: 0, end: 2 });
    expect(dueRange(times, 2, 150, 1000)).toEqual({ start: 2, end: 2 });
    expect(dueRange(times, 2, 300, 1000)).toEqual({ start: 2, end: 4 });
  });

  it("skips frames that fell too far behind, as after a sleeping tab", () => {
    // At 1250 ms, the frame at 200 ms is over a second behind.
    expect(dueRange(times, 0, 1250, 1000)).toEqual({ start: 3, end: 4 });
    expect(dueRange(times, 0, 9000, 1000)).toEqual({ start: 5, end: 5 });
  });

  it("sends a backlog a slice at a time, without skipping any of it", () => {
    expect(dueRange(times, 0, 400, 90_000, 2)).toEqual({ start: 0, end: 2 });
    expect(dueRange(times, 2, 400, 90_000, 2)).toEqual({ start: 2, end: 4 });
    expect(dueRange(times, 4, 400, 90_000, 2)).toEqual({ start: 4, end: 4 });
  });
});

describe("helpers", () => {
  it("turns hex data into bytes", () => {
    expect(hexToBytes("01ff7A")).toEqual([1, 255, 122]);
    expect(hexToBytes("")).toEqual([]);
  });

  it("formats a playback position", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(668_400)).toBe("11:08");
  });
});

describe("simulation", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date", "performance"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    ws.injectSimulated.mockClear();
    ws.setSimulating.mockClear();
    store.clear.mockClear();
  });

  afterEach(() => {
    stopSimulation();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("plays a log at its own pace, loops, and hands back to the live feed on stop", async () => {
    parse.mockResolvedValue({
      frames: [frame(0, 0x0a5, "0102"), frame(100, 0x7d2, "03"), frame(300, 0x0a5, "04")],
      warnings: [],
      errors: [],
    });

    await startSimulation(new File(["x"], "run.csv"));

    expect(getSimulation()).toMatchObject({ status: "playing", fileName: "run.csv", durationMs: 300 });
    expect(ws.setSimulating).toHaveBeenCalledWith(true);
    expect(store.clear).toHaveBeenCalledWith("live");

    vi.advanceTimersByTime(50);
    expect(batches()).toEqual([[0x0a5]]);
    const first = ws.injectSimulated.mock.calls[0][0] as { messages: { data: number[] }[] };
    expect(first.messages[0].data).toEqual([1, 2]);

    vi.advanceTimersByTime(100);
    expect(batches()).toEqual([[0x0a5], [0x7d2]]);

    // The last frame at 300 ms, then the log starts again.
    vi.advanceTimersByTime(200);
    expect(batches()).toEqual([[0x0a5], [0x7d2], [0x0a5], [0x0a5]]);

    store.clear.mockClear();
    stopSimulation();
    expect(ws.setSimulating).toHaveBeenLastCalledWith(false);
    expect(store.clear).toHaveBeenCalledWith("live");
    expect(getSimulation().status).toBe("off");
  });

  it("sends link stats once a second so the link reads as up", async () => {
    parse.mockResolvedValue({ frames: [frame(0, 1, "00"), frame(60_000, 2, "00")], warnings: [], errors: [] });
    await startSimulation(new File(["x"], "run.csv"));

    vi.advanceTimersByTime(1000);

    expect(ws.injectSimulated).toHaveBeenCalledWith(
      expect.objectContaining({ type: "system_stats", missing: 0, car_alive: true })
    );
    expect(getSimulation().positionMs).toBe(1000);
  });

  it("keeps its place when the speed changes", async () => {
    parse.mockResolvedValue({ frames: [frame(0, 1, "00"), frame(60_000, 2, "00")], warnings: [], errors: [] });
    await startSimulation(new File(["x"], "run.csv"));

    vi.advanceTimersByTime(1000);
    setSimulationSpeed(4);
    vi.advanceTimersByTime(1000);

    expect(getSimulation().positionMs).toBe(5000);
    setSimulationSpeed(1);
  });

  it("reports a file it can't play and leaves the live feed alone", async () => {
    parse.mockResolvedValue({ frames: [], warnings: [], errors: [{ message: "Not a CAN log." }] });

    await startSimulation(new File(["x"], "notes.csv"));

    expect(getSimulation()).toMatchObject({ status: "off", error: "Couldn't play notes.csv: Not a CAN log." });
    expect(ws.setSimulating).not.toHaveBeenCalledWith(true);
  });
});
