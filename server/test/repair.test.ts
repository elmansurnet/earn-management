import { describe, it, expect, vi } from 'vitest';
import { openDb } from '../src/db/index.js';
import { RepairController } from '../src/repair/ladder.js';

const MIN = 60_000;
const H = 60 * MIN;

function mk(over: Partial<{ auto: boolean; kill: boolean; mass: boolean; fail: boolean }> = {}, db = openDb(':memory:')) {
  const st = { t: 1_000_000, auto: over.auto ?? true, kill: over.kill ?? false, mass: over.mass ?? false, fail: over.fail ?? false };
  const calls: string[] = [];
  const notes: string[] = [];
  const timers: { at: number; res: () => void }[] = [];
  const run = vi.fn(async (s: string, p: string) => { calls.push(`${s}:${p}`); if (st.fail) throw new Error('boom'); });
  const sleep = (ms: number) => new Promise<void>((res) => { timers.push({ at: st.t + ms, res }); });
  const adv = async (ms: number) => {
    st.t += ms;
    for (const x of timers.filter((x) => x.at <= st.t)) { timers.splice(timers.indexOf(x), 1); x.res(); }
    await new Promise((r) => setImmediate(r));
  };
  const c = new RepairController({
    run, now: () => st.t, sleep, db, log: () => {},
    isAuto: () => st.auto, killSwitch: () => st.kill, massOutage: () => st.mass,
    notify: (s, m) => notes.push(`${s}:${m}`),
  });
  return { c, st, calls, notes, run, adv, db, mkAgain: () => mk(over, db) };
}

describe('RepairController', () => {
  it('restarts then reboots after 5 min if not recovered, then notifies', async () => {
    const { c, calls, notes, adv } = mk();
    expect(await c.onDisconnected('a', 'earnapp_stopped')).toBe('started');
    expect(calls).toEqual(['a:restart_earnapp']);
    await adv(5 * MIN);
    await c.whenIdle('a');
    expect(calls).toEqual(['a:restart_earnapp', 'a:reboot']);
    expect(notes).toHaveLength(1);
  });
  it('recovered before 5 min cancels reboot', async () => {
    const { c, calls, adv } = mk();
    await c.onDisconnected('a', 'earnapp_stopped');
    await adv(2 * MIN);
    c.onRecovered('a');
    await adv(5 * MIN);
    await c.whenIdle('a');
    expect(calls).toEqual(['a:restart_earnapp']);
  });
  it.each([['dns_fail'], ['link_down']] as const)('holds on %s', async (cause) => {
    const { c, run } = mk();
    expect(await c.onDisconnected('a', cause)).toBe('held');
    expect(run).not.toHaveBeenCalled();
  });
  it('holds on mass outage', async () => {
    const { c, run } = mk({ mass: true });
    expect(await c.onDisconnected('a', 'unknown')).toBe('held');
    expect(run).not.toHaveBeenCalled();
  });
  it('kill switch skips', async () => {
    const { c, run } = mk({ kill: true });
    expect(await c.onDisconnected('a', 'unknown')).toBe('skipped');
    expect(run).not.toHaveBeenCalled();
  });
  it('4th attempt within 24h is exhausted', async () => {
    const { c, calls, notes, adv } = mk();
    for (let i = 0; i < 3; i++) {
      expect(await c.onDisconnected('a', 'unknown')).toBe('started');
      await adv(5 * MIN);
      await c.whenIdle('a');
      await adv(10 * MIN);
    }
    expect(await c.onDisconnected('a', 'unknown')).toBe('exhausted');
    expect(calls.filter((x) => x.endsWith('restart_earnapp'))).toHaveLength(3);
    expect(notes.length).toBeGreaterThanOrEqual(4);
    await adv(25 * H);
    expect(await c.onDisconnected('a', 'unknown')).toBe('started');
  });
  it('cooldown: second disconnect within 10 min is skipped', async () => {
    const { c, calls, adv } = mk();
    await c.onDisconnected('a', 'unknown');
    c.onRecovered('a');
    await c.whenIdle('a');
    await adv(3 * MIN);
    expect(await c.onDisconnected('a', 'unknown')).toBe('skipped');
    expect(calls).toEqual(['a:restart_earnapp']);
  });
  it('second disconnect during in-progress ladder is skipped', async () => {
    const { c, calls } = mk();
    await c.onDisconnected('a', 'unknown');
    expect(await c.onDisconnected('a', 'unknown')).toBe('skipped');
    expect(calls).toHaveLength(1);
  });
  it('isAuto false skips, manualRepair still runs ladder', async () => {
    const { c, calls, adv } = mk({ auto: false, kill: true });
    expect(await c.onDisconnected('a', 'unknown')).toBe('skipped');
    expect(calls).toEqual([]);
    const p = c.manualRepair('a');
    await adv(0);
    await adv(5 * MIN);
    await p;
    expect(calls).toEqual(['a:restart_earnapp', 'a:reboot']);
  });
  it('attempts persist across controllers on same db', async () => {
    const m = mk();
    for (let i = 0; i < 3; i++) {
      await m.c.onDisconnected('a', 'unknown');
      await m.adv(5 * MIN);
      await m.c.whenIdle('a');
      await m.adv(10 * MIN);
    }
    const m2 = m.mkAgain();
    m2.st.t = m.st.t;
    expect(await m2.c.onDisconnected('a', 'unknown')).toBe('exhausted');
  });
  it('run rejection does not throw, still tries reboot', async () => {
    const { c, calls, adv } = mk({ fail: true });
    await expect(c.onDisconnected('a', 'unknown')).resolves.toBe('started');
    await adv(5 * MIN);
    await c.whenIdle('a');
    expect(calls).toEqual(['a:restart_earnapp', 'a:reboot']);
  });
});
