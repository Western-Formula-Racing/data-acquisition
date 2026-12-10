import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, Set<(data: any) => void>>();
const ingestMessage = vi.fn();
const isIngestionSuppressed = vi.fn(() => false);
const getMessageCount = vi.fn(() => 0);

vi.mock('./WebSocketService', () => ({
  webSocketService: {
    on: vi.fn((type: string, handler: (data: any) => void) => {
      const set = handlers.get(type) ?? new Set();
      set.add(handler);
      handlers.set(type, set);
    }),
    isIngestionSuppressed,
    getMessageCount,
  },
}));

vi.mock('../lib/DataStore', () => ({
  dataStore: {
    ingestMessage,
  },
}));

function emit(type: string, data: any): void {
  handlers.get(type)?.forEach((handler) => handler(data));
}

describe('TelemetryHandler', () => {
  beforeEach(() => {
    handlers.clear();
    vi.clearAllMocks();
    // A fresh handler per test, since initialize() only registers its listeners once.
    vi.resetModules();
  });

  it('routes UTS and relay heartbeat frames to the heartbeat diagnostic message', async () => {
    const { DIAG_MSG_IDS, telemetryHandler } = await import('./TelemetryHandler');
    telemetryHandler.initialize();

    emit('decoded', [
      { canId: 1999, signals: {}, rawData: '00 00 00 00 00 00 00 00', time: 1000 },
      { canId: 0x7FD, signals: {}, rawData: 'FA AA FA AA 00 00 00 00', time: 2000 },
    ]);

    expect(ingestMessage).toHaveBeenCalledTimes(2);
    expect(ingestMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({
      msgID: DIAG_MSG_IDS.HEARTBEAT,
      messageName: 'Heartbeat',
      timestamp: 1000,
    }));
    expect(ingestMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({
      msgID: DIAG_MSG_IDS.HEARTBEAT,
      messageName: 'Heartbeat',
      timestamp: 2000,
    }));
  });

  it('keeps the car linked through seconds with no packets while the base still hears it', async () => {
    const { DIAG_MSG_IDS, telemetryHandler } = await import('./TelemetryHandler');
    telemetryHandler.initialize();

    emit('system_stats', { type: 'system_stats', received: 0, missing: 0, recovered: 0, car_alive: true });

    expect(ingestMessage).toHaveBeenCalledWith(expect.objectContaining({
      msgID: DIAG_MSG_IDS.SYSTEM_STATS,
      data: expect.objectContaining({ car_alive: { sensorReading: 1, unit: '' } }),
    }));
    expect(ingestMessage).toHaveBeenCalledWith(expect.objectContaining({
      msgID: DIAG_MSG_IDS.CAR_LINK,
      data: expect.objectContaining({ linked: expect.objectContaining({ sensorReading: 1 }) }),
    }));
  });

  it('falls back to the packet count from a base that does not send car_alive', async () => {
    const { DIAG_MSG_IDS, telemetryHandler } = await import('./TelemetryHandler');
    telemetryHandler.initialize();

    emit('system_stats', { type: 'system_stats', received: 0, missing: 0, recovered: 0 });

    expect(ingestMessage).toHaveBeenCalledWith(expect.objectContaining({
      msgID: DIAG_MSG_IDS.CAR_LINK,
      data: expect.objectContaining({ linked: expect.objectContaining({ sensorReading: 0 }) }),
    }));
  });

  it('adds a Car Pi row from the car Pi readings in system_stats', async () => {
    const { DIAG_MSG_IDS, telemetryHandler } = await import('./TelemetryHandler');
    telemetryHandler.initialize();

    emit('system_stats', { type: 'system_stats', received: 3, missing: 0, recovered: 0, car_pi: { cpu_temp_c: 61.5 } });

    expect(ingestMessage).toHaveBeenCalledWith(expect.objectContaining({
      msgID: DIAG_MSG_IDS.CAR_PI,
      messageName: 'Car Pi',
      data: { cpu_temp: { sensorReading: 61.5, unit: '°C' } },
    }));
  });

  it('adds no Car Pi row when the reading is stale or missing', async () => {
    const { DIAG_MSG_IDS, telemetryHandler } = await import('./TelemetryHandler');
    telemetryHandler.initialize();

    emit('system_stats', { type: 'system_stats', received: 3, missing: 0, recovered: 0, car_pi: null });
    emit('system_stats', { type: 'system_stats', received: 3, missing: 0, recovered: 0, car_pi: { cpu_temp_c: null } });

    expect(ingestMessage).not.toHaveBeenCalledWith(expect.objectContaining({ msgID: DIAG_MSG_IDS.CAR_PI }));
  });
});
