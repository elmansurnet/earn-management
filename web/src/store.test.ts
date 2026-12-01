import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOGOUT_EVENT } from './api';
import { POLL_MS, startLive } from './store';
import type { Overview } from './types';

class FakeSocket {
  static all: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor() { FakeSocket.all.push(this); }
  close() { this.closed = true; }
  open() { this.onopen?.(); }
  push(o: Overview) { this.onmessage?.({ data: JSON.stringify({ type: 'overview', data: o }) }); }
  drop(code = 1006) { this.onclose?.({ code }); }
}

const ov = (ts: number): Overview => ({
  ts, kpis: { online: 0, total: 0, earnedToday: 0, avgEarnappUptimeMs: 0, avgStbUptimeS: 0, idle: 0, sharedIpCount: 0, backupCount: 0 },
  stations: [], unmapped: 0, attention: [], ipRanking: [], sharedIps: [], session: { status: 'valid', checkedAt: null }, warnings: [], dayStart: 0, dayStartLabel: '07:15 WIB', lastEarnUpdate: null, withdrawals: [],
});

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); FakeSocket.all = []; });
afterEach(() => { vi.useRealTimers(); });

function setup(fetchOverview = vi.fn(async () => ov(1))) {
  const got: Overview[] = [];
  const conn: boolean[] = [];
  const stop = startLive({
    onOverview: (o) => got.push(o), onConnection: (c) => conn.push(c), fetchOverview,
    createSocket: () => new FakeSocket() as unknown as WebSocket,
  });
  return { got, conn, stop, fetchOverview };
}

describe('startLive', () => {
  it('reconnects with backoff 1s, 2s, 4s ... capped at 30s', async () => {
    const { stop } = setup();
    await flush();
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      const before = FakeSocket.all.length;
      FakeSocket.all[before - 1]!.drop();
      let waited = 0;
      while (FakeSocket.all.length === before && waited < 40_000) { await vi.advanceTimersByTimeAsync(500); waited += 500; }
      delays.push(waited);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    stop();
  });

  it('resets the backoff after a successful open', async () => {
    const { stop } = setup();
    await flush();
    FakeSocket.all[0]!.drop();
    await vi.advanceTimersByTimeAsync(1000);
    FakeSocket.all[1]!.drop();
    await vi.advanceTimersByTimeAsync(2000);
    FakeSocket.all[2]!.open();
    FakeSocket.all[2]!.drop();
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeSocket.all).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.all).toHaveLength(4);
    stop();
  });

  it('polls every 15 s while down, with a single timer, and stops when the socket opens', async () => {
    const { stop, fetchOverview } = setup();
    await flush();
    expect(fetchOverview).toHaveBeenCalledTimes(1); // initial paint
    FakeSocket.all[0]!.drop();
    FakeSocket.all[0]!.drop(); // duplicate close must not add a second timer
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    const during = fetchOverview.mock.calls.length;
    expect(during).toBeLessThanOrEqual(1 + 1 + 2 + 1); // initial + start + 2 ticks (+ reconnect re-entry)
    FakeSocket.all.at(-1)!.open();
    const n = fetchOverview.mock.calls.length;
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(fetchOverview.mock.calls.length).toBe(n);
    stop();
  });

  it('close code 4401 does not reconnect and emits logout', async () => {
    const h = vi.fn();
    window.addEventListener(LOGOUT_EVENT, h);
    const { stop } = setup();
    await flush();
    FakeSocket.all[0]!.drop(4401);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(h).toHaveBeenCalledTimes(1);
    window.removeEventListener(LOGOUT_EVENT, h);
    stop();
  });

  it('keeps backing off when createSocket throws', async () => {
    let calls = 0;
    const times: number[] = [];
    const start = Date.now();
    const stop = startLive({
      onOverview: () => {}, fetchOverview: async () => ov(1),
      createSocket: () => { calls++; times.push(Date.now() - start); throw new Error('boom'); },
    });
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000);
    expect(calls).toBe(5);
    expect(times).toEqual([0, 1000, 3000, 7000, 15000]);
    stop();
  });

  it('a stale poll response does not overwrite a newer websocket frame', async () => {
    let resolvePoll!: (o: Overview) => void;
    const slow = vi.fn(() => new Promise<Overview>((r) => { resolvePoll = r; }));
    const { got, stop } = setup(slow);
    await flush();
    FakeSocket.all[0]!.open();
    FakeSocket.all[0]!.push(ov(200));
    resolvePoll(ov(100));
    await flush();
    expect(got.map((o) => o.ts)).toEqual([200]);
    FakeSocket.all[0]!.push(ov(300));
    expect(got.map((o) => o.ts)).toEqual([200, 300]);
    stop();
  });

  it('stop closes the socket and halts timers', async () => {
    const { stop, fetchOverview } = setup();
    await flush();
    FakeSocket.all[0]!.drop();
    stop();
    const n = fetchOverview.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchOverview.mock.calls.length).toBe(n);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('final review: lastTs resets on reconnect (server clock stepped back) and frames without a valid ts are ignored', async () => {
    const { got, stop } = setup(vi.fn(async () => ov(0)));
    await flush();
    FakeSocket.all[0]!.open();
    FakeSocket.all[0]!.push(ov(5000));
    FakeSocket.all[0]!.push({ ...ov(0), ts: NaN } as Overview);
    FakeSocket.all[0]!.onmessage?.({ data: JSON.stringify({ type: 'overview', data: { ...ov(0), ts: undefined } }) });
    expect(got.every((o) => Number.isFinite(o.ts))).toBe(true);
    expect(got.at(-1)!.ts).toBe(5000);
    FakeSocket.all[0]!.drop();
    await vi.advanceTimersByTimeAsync(1000);
    FakeSocket.all[1]!.open();
    FakeSocket.all[1]!.push(ov(3000)); // server restarted with a clock 2 s behind
    expect(got.at(-1)!.ts).toBe(3000);
    stop();
  });
});
