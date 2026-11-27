import { describe, it, expect, vi } from 'vitest';
import { dispatch, ConfirmationError, MAX_OUTPUT_BYTES } from '../src/commands/dispatcher.js';
import { PRESET_LABELS, isPreset } from '../src/commands/presets.js';
import { writeAudit } from '../src/audit.js';
import { openDb } from '../src/db/index.js';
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
    expect(audit.mock.calls[0][0]).toMatchObject({ action: 'command', detail: { targets: 3, kind: 'shell', command: 'df -h' } });
    expect(audit.mock.calls[1][0]).toMatchObject({ action: 'command', detail: { targets: 1, kind: 'preset', command: 'status' } });
  });

  it('rejects an unknown preset before any send', () => {
    const send = vi.fn();
    const { deps, audit } = mkDeps(send);
    expect(() => dispatch(['a'], { kind: 'preset', name: 'rm_rf' }, {}, deps)).toThrow(/unknown preset/);
    expect(() => dispatch(['a'], { kind: 'preset' }, {}, deps)).toThrow(/unknown preset/);
    expect(send).not.toHaveBeenCalled();
    expect(audit.mock.calls.map((c) => c[0].action)).toEqual(['command_rejected', 'command_rejected']);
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
    expect(send.mock.calls[0][1]).toMatchObject({ t: 'cmd', kind: 'preset', name: 'reboot', timeout_s: 12 });
  });
});

describe('presets and audit', () => {
  it('exposes exactly the six presets', () => {
    expect(Object.keys(PRESET_LABELS).sort()).toEqual(
      ['earnapp_log', 'reboot', 'restart_earnapp', 'restart_tailscale', 'status', 'update_agent']);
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
