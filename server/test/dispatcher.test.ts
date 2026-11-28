import { describe, it, expect, vi } from 'vitest';
import { dispatch, ConfirmationError, MAX_OUTPUT_BYTES, truncateOutput } from '../src/commands/dispatcher.js';
import { PRESET_LABELS, isPreset } from '../src/commands/presets.js';
import { writeAudit } from '../src/audit.js';
import { openDb } from '../src/db/index.js';
import { CommandStore } from '../src/commands/store.js';
import type { Cmd, CmdResult } from '../src/protocol.js';

const ok = (id: string, over: Partial<CmdResult> = {}): CmdResult =>
  ({ t: 'cmd_result', id, exit_code: 0, stdout: 'ok', stderr: '', timed_out: false, ...over });
const names = (n: number) => Array.from({ length: n }, (_, i) => `STB-${i}`);
async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}
const mkDeps = (send: (s: string, c: Cmd) => Promise<CmdResult>) => {
  const audit = vi.fn();
  return { deps: { send, audit }, audit };
};

describe('dispatch', () => {
  it('never exceeds concurrency 10 across 45 targets', async () => {
    let cur = 0, peak = 0;
    const { deps } = mkDeps(async (_s, c) => {
      cur++; peak = Math.max(peak, cur);
      await new Promise((r) => setTimeout(r, 5));
      cur--;
      return ok(c.id);
    });
    const res = await collect(dispatch(names(45), { kind: 'shell', script: 'uptime' }, { confirm: 45 }, deps));
    expect(res).toHaveLength(45);
    expect(peak).toBeLessThanOrEqual(10);
    expect(peak).toBeGreaterThan(1);
  });

  it('a silent target yields {error:timeout}; the other 44 finish', async () => {
    const { deps } = mkDeps((s, c) => (s === 'STB-7' ? new Promise<CmdResult>(() => {}) : Promise.resolve(ok(c.id))));
    const res = await collect(dispatch(names(45), { kind: 'shell', script: 'x' }, { confirm: 45, timeoutS: 1, graceMs: 0 }, deps));
    expect(res).toHaveLength(45);
    expect(res.find((r) => r.station === 'STB-7')!.result).toEqual({ error: 'timeout' });
    expect(res.filter((r) => 'exit_code' in r.result)).toHaveLength(44);
  });

  it('truncates 200 KB stdout to at most 65536 bytes', async () => {
    const { deps } = mkDeps(async (_s, c) => ok(c.id, { stdout: 'a'.repeat(200_000), stderr: 'é'.repeat(100_000) }));
    const [r] = await collect(dispatch(['STB-1'], { kind: 'shell', script: 'x' }, {}, deps));
    const res = r.result as CmdResult;
    expect(Buffer.byteLength(res.stdout)).toBe(65536);
    expect(MAX_OUTPUT_BYTES).toBe(65536);
    expect(Buffer.byteLength(res.stderr)).toBeLessThanOrEqual(65536);
    expect(res.stderr).not.toContain('�');
  });

  it('requires confirm === target count when more than one target', async () => {
    const { deps, audit } = mkDeps(async (_s, c) => ok(c.id));
    const spec = { kind: 'shell' as const, script: 'x' };
    expect(() => dispatch(['a', 'b'], spec, {}, deps)).toThrow(ConfirmationError);
    expect(() => dispatch(['a', 'b'], spec, { confirm: 3 }, deps)).toThrow(ConfirmationError);
    expect(await collect(dispatch(['a', 'b'], spec, { confirm: 2 }, deps))).toHaveLength(2);
    expect(await collect(dispatch(['a'], spec, {}, deps))).toHaveLength(1);
    const actions = audit.mock.calls.map((c) => c[0].action);
    expect(actions.filter((a) => a === 'command_rejected')).toHaveLength(2);
    expect(actions.filter((a) => a === 'command')).toHaveLength(2);
  });

  it('does not send anything when rejected', () => {
    const send = vi.fn();
    const { deps } = mkDeps(send);
    expect(() => dispatch(['a', 'b'], { kind: 'shell', script: 'x' }, {}, deps)).toThrow(ConfirmationError);
    expect(send).not.toHaveBeenCalled();
  });

  it('writes exactly one audit entry with target count and command body', async () => {
    const { deps, audit } = mkDeps(async (_s, c) => ok(c.id));
    await collect(dispatch(names(3), { kind: 'shell', script: 'df -h' }, { confirm: 3 }, deps));
    await collect(dispatch(['a'], { kind: 'preset', name: 'status' }, {}, deps));
    expect(audit).toHaveBeenCalledTimes(2);
    expect(audit.mock.calls[0][0]).toMatchObject({ action: 'command', detail: { targets: names(3), count: 3, kind: 'shell', command: 'df -h' } });
    expect(audit.mock.calls[1][0]).toMatchObject({ action: 'command', detail: { targets: ['a'], count: 1, kind: 'preset', command: 'status' } });
  });

  it('rejects an unknown preset before any send', () => {
    const send = vi.fn();
    const { deps, audit } = mkDeps(send);
    expect(() => dispatch(['a'], { kind: 'preset', name: 'rm_rf' }, {}, deps)).toThrow(/unknown preset/);
    expect(() => dispatch(['a'], { kind: 'preset' }, {}, deps)).toThrow(/unknown preset/);
    expect(send).not.toHaveBeenCalled();
    expect(audit.mock.calls.map((c) => c[0].action)).toEqual(['command_rejected', 'command_rejected']);
  });

  it('rejects string confirm, invalid kind, blank script, nameless preset before any send', () => {
    const send = vi.fn();
    const { deps, audit } = mkDeps(send);
    expect(() => dispatch(['a', 'b'], { kind: 'shell', script: 'x' }, { confirm: '2' as any }, deps)).toThrow(ConfirmationError);
    expect(() => dispatch(['a'], { kind: 'exec' as any, script: 'x' }, {}, deps)).toThrow(/invalid command kind/);
    expect(() => dispatch(['a'], { kind: 'shell', script: '   \n' }, {}, deps)).toThrow(/empty script/);
    expect(() => dispatch(['a'], { kind: 'shell' }, {}, deps)).toThrow(/empty script/);
    expect(() => dispatch(['a'], { kind: 'preset', name: '' }, {}, deps)).toThrow(/unknown preset/);
    expect(send).not.toHaveBeenCalled();
    expect(audit.mock.calls.map((c) => c[0].action)).toEqual(Array(5).fill('command_rejected'));
  });

  it('UTF-8 truncation backs up when 65536 falls mid-character', () => {
    // 'a' + 21845 x 3-byte chars = 65536 bytes exactly at char end; prefix 2 'a' puts the cut mid-char
    const s = 'aa' + '€'.repeat(30000);
    expect(Buffer.from(s)[65536] & 0xc0).toBe(0x80); // cut point is a continuation byte
    const t = truncateOutput(s);
    expect(Buffer.byteLength(t)).toBeLessThanOrEqual(65536);
    expect(Buffer.byteLength(t)).toBe(65534);
    expect(t).not.toContain('�');
    expect(t.endsWith('€')).toBe(true);
  });

  it('a rejecting send affects only that target', async () => {
    const { deps } = mkDeps((s, c) => (s === 'b' ? Promise.reject(new Error('station offline')) : Promise.resolve(ok(c.id))));
    const res = await collect(dispatch(['a', 'b', 'c'], { kind: 'shell', script: 'x' }, { confirm: 3 }, deps));
    expect(res.find((r) => r.station === 'b')!.result).toEqual({ error: 'station offline' });
    expect(res.filter((r) => 'exit_code' in r.result)).toHaveLength(2);
  });

  it('sends cmd with kind, name/script and timeout_s', async () => {
    const send = vi.fn(async (_s: string, c: Cmd) => ok(c.id));
    await collect(dispatch(['a'], { kind: 'preset', name: 'reboot' }, { timeoutS: 12 }, mkDeps(send).deps));
    expect(send.mock.calls[0][1]).toMatchObject({ t: 'cmd', kind: 'preset', name: 'reboot', timeout_s: 60 });
    await collect(dispatch(['a'], { kind: 'shell', script: 'uptime' }, { timeoutS: 12 }, mkDeps(send).deps));
    expect(send.mock.calls[1][1]).toMatchObject({ t: 'cmd', kind: 'shell', script: 'uptime', timeout_s: 12 });
  });
});

describe('fix wave S1: preset timeouts are the preset table values', () => {
  it('wifi_qc is sent with timeout_s=120 (request value ignored) and waited for >= 120 s', async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn((_s: string, _c: Cmd) => new Promise<CmdResult>(() => {}));
      const results: unknown[] = [];
      const run = dispatch(['a'], { kind: 'preset', name: 'wifi_qc' }, { timeoutS: 5 }, mkDeps(send).deps);
      void (async () => { for await (const x of run) results.push(x.result); })();
      await vi.advanceTimersByTimeAsync(0);
      expect(send.mock.calls[0][1]).toMatchObject({ kind: 'preset', name: 'wifi_qc', timeout_s: 120 });
      await vi.advanceTimersByTimeAsync(119_999);
      expect(results).toEqual([]); // not given up at 32 s (old default) nor at the request's 5 s
      await vi.advanceTimersByTimeAsync(60_000);
      await run.done;
      expect(results).toEqual([{ error: 'timeout' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('wifiid_renew_ip gets 300 s, update_agent 120 s; a shell request keeps its own value; default shell 30 s', async () => {
    const send = vi.fn(async (_s: string, c: Cmd) => ok(c.id));
    const { deps } = mkDeps(send);
    await collect(dispatch(['a'], { kind: 'preset', name: 'wifiid_renew_ip' }, {}, deps));
    await collect(dispatch(['a'], { kind: 'preset', name: 'update_agent' }, { timeoutS: 600 }, deps));
    await collect(dispatch(['a'], { kind: 'shell', script: 'x' }, { timeoutS: 77 }, deps));
    await collect(dispatch(['a'], { kind: 'shell', script: 'x' }, {}, deps));
    expect(send.mock.calls.map((c) => c[1].timeout_s)).toEqual([300, 120, 77, 30]);
  });
});

describe('presets and audit', () => {
  it('exposes the legacy six presets (plus the categorized ones)', () => {
    expect(Object.keys(PRESET_LABELS)).toEqual(expect.arrayContaining(
      ['earnapp_log', 'reboot', 'restart_earnapp', 'restart_tailscale', 'status', 'update_agent']));
    expect(isPreset('reboot')).toBe(true);
    expect(isPreset('nope')).toBe(false);
    expect(isPreset('toString')).toBe(false);
  });

  it('writeAudit inserts a row with JSON detail', () => {
    const db = openDb(':memory:');
    writeAudit(db, { action: 'command', detail: { targets: 2 } });
    const row = db.prepare('SELECT * FROM audit').get() as any;
    expect(row.action).toBe('command');
    expect(JSON.parse(row.detail_json)).toEqual({ targets: 2 });
    expect(row.ts).toBeGreaterThan(0);
    db.close();
  });
});

describe('final review I2: results persisted by the dispatcher, audit names the STBs', () => {
  function seeded() {
    const db = openDb(':memory:');
    const ins = db.prepare("INSERT INTO stations(name, token_hash) VALUES (?, 'h')");
    for (const n of ['a', 'b', 'c']) ins.run(n);
    return { db, store: new CommandStore(db, () => 1234) };
  }

  it('audit detail carries the target names and the command_id; the store gets every result', async () => {
    const { db, store } = seeded();
    const { deps, audit } = mkDeps(async (s, c) => (s === 'b' ? Promise.reject(new Error('station offline')) : ok(c.id, { stdout: `hi ${s}` })));
    const run = dispatch(['a', 'b', 'c'], { kind: 'shell', script: 'uptime' }, { confirm: 3 }, { ...deps, store });
    await collect(run);
    expect(audit.mock.calls[0][0]).toEqual({ action: 'command', detail: { command_id: run.id, targets: ['a', 'b', 'c'], count: 3, kind: 'shell', command: 'uptime' } });
    const d = store.get(run.id)!;
    expect(d).toMatchObject({ id: run.id, ts: 1234, kind: 'shell', body: 'uptime', source: 'command', targets: ['a', 'b', 'c'] });
    expect(d.results.map((r) => [r.station, r.exitCode, r.stdout, r.error])).toEqual([
      ['a', 0, 'hi a', null], ['b', null, '', 'station offline'], ['c', 0, 'hi c', null],
    ]);
    db.close();
  });

  it('keeps running and persisting when the consumer stops reading (HTTP client gone)', async () => {
    const { db, store } = seeded();
    const { deps } = mkDeps(async (s, c) => { await new Promise((r) => setTimeout(r, s === 'a' ? 1 : 30)); return ok(c.id); });
    const run = dispatch(['a', 'b', 'c'], { kind: 'shell', script: 'x' }, { confirm: 3 }, { ...deps, store });
    for await (const _ of run) break; // client disconnected after the first line
    await run.done;
    expect(store.get(run.id)!.results.map((r) => r.station).sort()).toEqual(['a', 'b', 'c']);
    db.close();
  });

  it('auto repair dispatches are audited as auto_repair with station and preset', async () => {
    const { db, store } = seeded();
    const { deps, audit } = mkDeps(async (_s, c) => ok(c.id));
    const run = dispatch(['a'], { kind: 'preset', name: 'restart_earnapp' }, { auditAction: 'auto_repair' }, { ...deps, store });
    await collect(run);
    expect(audit.mock.calls[0][0]).toMatchObject({ action: 'auto_repair', detail: { targets: ['a'], command: 'restart_earnapp', command_id: run.id } });
    expect(store.get(run.id)!.source).toBe('auto_repair');
    expect(store.list(10, undefined).map((c) => c.id)).toEqual([run.id]);
    db.close();
  });
});
