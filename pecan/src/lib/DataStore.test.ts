import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { dataStore, formatRate } from './DataStore';

describe('DataStore', () => {
  beforeEach(() => {
    dataStore.clear();
    dataStore.setRetentionWindow(30000);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Ingests one frame of msgID every `everyMs`, received as it's stamped. */
  function send(msgID: string, start: number, count: number, everyMs: number, skewMs = 0) {
    for (let i = 0; i < count; i++) {
      vi.setSystemTime(start + i * everyMs);
      dataStore.ingestMessage({
        msgID,
        messageName: 'TestMsg',
        data: {},
        rawData: '00',
        timestamp: start + i * everyMs - skewMs,
      });
    }
  }

  it('measures the rate from the gaps between frames', () => {
    const now = Date.now();
    send('0x100', now, 5, 200);
    expect(dataStore.getRate('0x100')).toEqual({ hz: 5, stopped: false });
  });

  it('reports a message that never arrived as stopped', () => {
    expect(dataStore.getRate('non-existent')).toEqual({ hz: null, stopped: true });
  });

  it('holds a steady rate for a message sent every 2 s', () => {
    // Counting frames in a 2 s window flickered this between 0.5 Hz and STOPPED.
    const now = Date.now();
    send('0x200', now, 5, 2000);
    for (const wait of [0, 500, 1000, 1500, 1999, 3000, 5900]) {
      vi.setSystemTime(now + 8000 + wait);
      expect(dataStore.getRate('0x200')).toEqual({ hz: 0.5, stopped: false });
    }
  });

  it('reads as stopped after 3 missed gaps, or 2 s for fast messages', () => {
    const now = Date.now();
    send('SLOW', now, 3, 2000);
    send('FAST', now + 4000, 10, 100);
    vi.setSystemTime(now + 4000 + 6001);
    expect(dataStore.getRate('SLOW').stopped).toBe(true);
    vi.setSystemTime(now + 4900 + 1999);
    expect(dataStore.getRate('FAST').stopped).toBe(false);
    vi.setSystemTime(now + 4900 + 2001);
    expect(dataStore.getRate('FAST')).toEqual({ hz: 10, stopped: true });
  });

  it('has no rate after a single frame', () => {
    const now = Date.now();
    send('ONCE', now, 1, 0);
    expect(dataStore.getRate('ONCE')).toEqual({ hz: null, stopped: false });
    vi.setSystemTime(now + 2001);
    expect(dataStore.getRate('ONCE').stopped).toBe(true);
  });

  it('reports a live rate when producer timestamps lag the browser clock (clock skew)', () => {
    // The car stamps frames with its own clock. If it runs behind this browser,
    // every frame looks old by wall clock even though data is streaming live.
    const now = Date.now();
    send('0xSKEW', now, 5, 200, 30_000);
    expect(dataStore.getRate('0xSKEW')).toEqual({ hz: 5, stopped: false });
  });

  it('still reports STOPPED when a skewed feed genuinely stops', () => {
    const now = Date.now();
    send('0xSKEWSTOP', now, 5, 200, 30_000);
    vi.setSystemTime(now + 800 + 3000);
    expect(dataStore.getRate('0xSKEWSTOP').stopped).toBe(true);
  });

  it('measures the rate at a paused cursor', () => {
    const now = Date.now();
    send('P', now, 5, 200);
    send('P', now + 10_000, 5, 1000);
    expect(dataStore.getRate('P', now + 900)).toEqual({ hz: 5, stopped: false });
    expect(dataStore.getRate('P', now + 5000).stopped).toBe(true);
    expect(dataStore.getRate('P', now + 14_000)).toEqual({ hz: 1, stopped: false });
    expect(dataStore.getRate('P', now - 1)).toEqual({ hz: null, stopped: true });
  });

  it('formats rates with an extra digit below 1 Hz', () => {
    expect(formatRate(null)).toBe('—');
    expect(formatRate(0.5)).toBe('0.50 Hz');
    expect(formatRate(1)).toBe('1.0 Hz');
    expect(formatRate(98.76)).toBe('98.8 Hz');
  });

  it('should return latest sample at or before cursor time', () => {
    const base = Date.now();
    dataStore.ingestMessage({ msgID: 'X', messageName: 'X', data: {}, rawData: '00', timestamp: base });
    dataStore.ingestMessage({ msgID: 'X', messageName: 'X', data: {}, rawData: '01', timestamp: base + 100 });
    dataStore.ingestMessage({ msgID: 'X', messageName: 'X', data: {}, rawData: '02', timestamp: base + 200 });

    expect(dataStore.getLatestAt('X', base + 150)?.rawData).toBe('01');
    expect(dataStore.getLatestAt('X', base + 50)?.rawData).toBe('00');
    expect(dataStore.getLatestAt('X', base - 1)).toBeUndefined();
  });

  it('should return history in explicit time window with getHistoryAt', () => {
    const base = Date.now();
    dataStore.ingestMessage({ msgID: 'H', messageName: 'H', data: {}, rawData: 'a', timestamp: base });
    dataStore.ingestMessage({ msgID: 'H', messageName: 'H', data: {}, rawData: 'b', timestamp: base + 100 });
    dataStore.ingestMessage({ msgID: 'H', messageName: 'H', data: {}, rawData: 'c', timestamp: base + 200 });

    const windowed = dataStore.getHistoryAt('H', 100, base + 200);
    expect(windowed.map((s) => s.rawData)).toEqual(['b', 'c']);
  });

  it('should return timeline-anchored latest map with getAllLatestAt', () => {
    const base = Date.now();
    dataStore.ingestMessage({ msgID: 'A1', messageName: 'A1', data: {}, rawData: '00', timestamp: base });
    dataStore.ingestMessage({ msgID: 'A1', messageName: 'A1', data: {}, rawData: '01', timestamp: base + 100 });
    dataStore.ingestMessage({ msgID: 'B1', messageName: 'B1', data: {}, rawData: '10', timestamp: base + 50 });

    const anchored = dataStore.getAllLatestAt(base + 75);
    expect(anchored.get('A1')?.rawData).toBe('00');
    expect(anchored.get('B1')?.rawData).toBe('10');
  });

  it('should round sensor values and default direction to rx', () => {
    const base = Date.now();
    dataStore.ingestMessage({
      msgID: 'R1',
      messageName: 'Round',
      data: { temp: { sensorReading: 12.34567, unit: 'C' } },
      rawData: 'AA',
      timestamp: base,
    });

    const latest = dataStore.getLatest('R1');
    expect(latest?.data.temp.sensorReading).toBe(12.346);
    expect(latest?.direction).toBe('rx');
  });

  it('should prune by retention window using newest sample timestamp', () => {
    const base = Date.now();
    dataStore.setRetentionWindow(100);
    dataStore.ingestMessage({ msgID: 'P1', messageName: 'P1', data: {}, rawData: 'old', timestamp: base });
    dataStore.ingestMessage({ msgID: 'P1', messageName: 'P1', data: {}, rawData: 'new', timestamp: base + 200 });

    const history = dataStore.getHistory('P1');
    expect(history.map((s) => s.rawData)).toEqual(['new']);
  });

  it('should notify and unsubscribe listeners', () => {
    const listener = vi.fn();
    const unsub = dataStore.subscribe(listener);

    dataStore.ingestMessage({ msgID: 'S1', messageName: 'S1', data: {}, rawData: '00' });
    expect(listener).toHaveBeenCalledWith('S1');

    unsub();
    dataStore.ingestMessage({ msgID: 'S1', messageName: 'S1', data: {}, rawData: '01' });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('should support trace subscriptions and clearTrace', () => {
    const traceListener = vi.fn();
    const unsub = dataStore.subscribeTrace(traceListener);

    dataStore.ingestMessage({ msgID: 'T1', messageName: 'T1', data: {}, rawData: '00' });
    expect(traceListener).toHaveBeenCalledTimes(1);
    expect(dataStore.getTrace()).toHaveLength(1);

    dataStore.clearTrace();
    expect(dataStore.getTrace()).toHaveLength(0);
    expect(traceListener).toHaveBeenCalledTimes(2);

    unsub();
  });

  it('should retain trace frames within retention window', () => {
    const base = Date.now();
    for (let i = 0; i < 10010; i += 1) {
      dataStore.ingestMessage({
        msgID: `C${i % 2}`,
        messageName: 'Cap',
        data: {},
        rawData: String(i),
        timestamp: base + i,
      });
    }

    const trace = dataStore.getTrace();
    expect(trace).toHaveLength(10010);
    expect(trace[0].rawData).toBe('0');

    dataStore.setRetentionWindow(1000);
    const prunedTrace = dataStore.getTrace();
    expect(prunedTrace.length).toBeLessThanOrEqual(1001);
    expect(Number(prunedTrace[0].rawData)).toBeGreaterThanOrEqual(9009);
  });

  it('should expose stats and clearMessage behavior', () => {
    const base = Date.now();
    dataStore.ingestMessage({ msgID: 'M1', messageName: 'M1', data: {}, rawData: '00', timestamp: base });
    dataStore.ingestMessage({ msgID: 'M2', messageName: 'M2', data: {}, rawData: '11', timestamp: base + 5 });

    const stats = dataStore.getStats();
    expect(stats.totalMessages).toBe(2);
    expect(stats.totalSamples).toBe(2);
    expect(stats.oldestSample).toBe(base);
    expect(stats.newestSample).toBe(base + 5);

    dataStore.clearMessage('M1');
    expect(dataStore.getLatest('M1')).toBeUndefined();
    expect(dataStore.getLatest('M2')?.rawData).toBe('11');
  });
});

// ── P0-2: version-counter ─────────────────────────────────────────────────────
// DataStore exposes a version tick that increments on every write so subscribers
// (specifically useAllLatestMessages) can skip redundant Map rebuilds.
describe('DataStore version tick (P0-2)', () => {
  beforeEach(() => {
    dataStore.clear();
    dataStore.setRetentionWindow(30000);
    vi.useFakeTimers();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('increments version on every ingestMessage call', () => {
    const base = Date.now();
    const v0 = dataStore.getVersion();
    dataStore.ingestMessage({ msgID: 'V1', messageName: 'V1', data: {}, rawData: '01', timestamp: base });
    const v1 = dataStore.getVersion();
    expect(v1).toBeGreaterThan(v0);

    dataStore.ingestMessage({ msgID: 'V1', messageName: 'V1', data: {}, rawData: '02', timestamp: base + 1 });
    expect(dataStore.getVersion()).toBeGreaterThan(v1);
  });

  it('increments version on ingestMessagesBatch', () => {
    const base = Date.now();
    const v0 = dataStore.getVersion();
    dataStore.ingestMessagesBatch([
      { msgID: 'B1', messageName: 'B1', data: {}, rawData: '01', timestamp: base },
      { msgID: 'B2', messageName: 'B2', data: {}, rawData: '02', timestamp: base },
    ]);
    expect(dataStore.getVersion()).toBeGreaterThan(v0);
  });

  it('increments version on clear and clearMessage', () => {
    const base = Date.now();
    dataStore.ingestMessage({ msgID: 'C1', messageName: 'C1', data: {}, rawData: '01', timestamp: base });
    const v0 = dataStore.getVersion();

    dataStore.clearMessage('C1');
    expect(dataStore.getVersion()).toBeGreaterThan(v0);

    dataStore.ingestMessage({ msgID: 'C2', messageName: 'C2', data: {}, rawData: '02', timestamp: base });
    const v2 = dataStore.getVersion();
    dataStore.clear();
    expect(dataStore.getVersion()).toBeGreaterThan(v2);
  });
});

// ── P0-3: ingestMessage allocation correctness ─────────────────────────────────
describe('DataStore ingestMessage data handling (P0-3)', () => {
  beforeEach(() => {
    dataStore.clear();
    dataStore.setRetentionWindow(30000);
    vi.useFakeTimers();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('rounds fractional sensor readings to 3 decimal places', () => {
    const base = Date.now();
    dataStore.ingestMessage({
      msgID: 'R1',
      messageName: 'R1',
      data: { rpm: { sensorReading: 1234.56789, unit: 'rpm' } },
      rawData: 'BB',
      timestamp: base,
    });
    expect(dataStore.getLatest('R1')!.data.rpm.sensorReading).toBe(1234.568);
  });

  it('does not mutate the original data object passed to ingestMessage', () => {
    const base = Date.now();
    const originalData = { temp: { sensorReading: 99.999999, unit: 'C' } };
    dataStore.ingestMessage({
      msgID: 'R2',
      messageName: 'R2',
      data: originalData,
      rawData: 'CC',
      timestamp: base,
    });
    // Store must never alias the caller's object.
    expect(dataStore.getLatest('R2')!.data).not.toBe(originalData);
    // And must not have mutated the original.
    expect(originalData.temp.sensorReading).toBe(99.999999);
  });

  it('handles empty data gracefully', () => {
    const base = Date.now();
    dataStore.ingestMessage({ msgID: 'E1', messageName: 'E1', data: {}, rawData: '', timestamp: base });
    expect(dataStore.getLatest('E1')!.data).toEqual({});
  });

  it('defaults direction to rx when not provided', () => {
    const base = Date.now();
    dataStore.ingestMessage({ msgID: 'D1', messageName: 'D1', data: {}, rawData: '00', timestamp: base });
    expect(dataStore.getLatest('D1')!.direction).toBe('rx');
  });
});
