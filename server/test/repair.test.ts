import { describe, it, expect, vi } from 'vitest';
import { openDb } from '../src/db/index.js';
import { RepairController } from '../src/repair/ladder.js';

const MIN = 60_000;
const H = 60 * MIN;

function mk(over: Partial<{ auto: boolean; kill: boolean; mass: boolean; fail: boolean }> = {}, db = openDb(':memory:')) {
  const st = { t: 1_000_000, auto: over.auto ?? true, kill: over.kill ?? false, mass: over.mass ?? false, fail: over.fail ?? false, status: 'disconnected' as string | null };
  const calls: string[] = [];
  const notes: string[] = [];
  const timers: { at: number; res: () => void }[] = [];
  const run = vi.fn(async (s: string, p: string) => { calls.push(`${s}:${p}`); if (st.fail) throw new Error('boom'); });
  const signals: AbortSignal[] = [];
  const logs: string[] = [];
  const sleep = (ms: number, sig?: AbortSignal) => new Promise<void>((res) => { if (sig) signals.push(sig); timers.push({ at: st.t + ms, res }); });
  const adv = async (ms: number) => {
    st.t += ms;
    for (const x of timers.filter((x) => x.at <= st.t)) { timers.splice(timers.indexOf(x), 1); x.res(); }
    await new Promise((r) => setImmediate(r));
  };
  const c = new RepairController({
    run, now: () => st.t, sleep, db, log: (m: string) => { logs.push(m); },
    isAuto: () => st.auto, killSwitch: () => st.kill, massOutage: () => st.mass,
    currentStatus: () => st.status as never,
    notify: (s, m) => notes.push(`${s}:${m}`),
  });
  return { c, st, calls, notes, run, adv, db, logs, signals, mkAgain: () => mk(over, db) };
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
  it('U6 fix: forget (station deleted) cancels the ladder and drops the attempt budget / exhausted marker', async () => {
    const { c, calls, adv, db } = mk();
    await c.onDisconnected('a', 'earnapp_stopped');
    db.prepare("INSERT INTO settings(key, value) VALUES('repair_exhausted_notified:a', '1')").run();
    c.forget('a');
    await adv(5 * MIN);
    await c.whenIdle('a');
    expect(calls).toEqual(['a:restart_earnapp']); // no reboot of a deleted station
    expect(db.prepare("SELECT key FROM settings WHERE key LIKE 'repair_%:a'").all()).toEqual([]);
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

  async function attempt(m: ReturnType<typeof mk>, gap = 10 * MIN) {
    const r = await m.c.onDisconnected('a', 'unknown');
    await m.adv(5 * MIN);
    await m.c.whenIdle('a');
    await m.adv(gap - 5 * MIN);
    return r;
  }

  describe('boundaries', () => {
    it('recovery at 4:59 cancels reboot', async () => {
      const { c, calls, adv } = mk();
      await c.onDisconnected('a', 'unknown');
      await adv(5 * MIN - 1000);
      c.onRecovered('a');
      await adv(10 * MIN);
      await c.whenIdle('a');
      expect(calls).toEqual(['a:restart_earnapp']);
    });
    it('reboot fires at exactly 5:00, not before', async () => {
      const { c, calls, adv } = mk();
      await c.onDisconnected('a', 'unknown');
      await adv(5 * MIN - 1000);
      expect(calls).toEqual(['a:restart_earnapp']);
      await adv(1000);
      await c.whenIdle('a');
      expect(calls).toEqual(['a:restart_earnapp', 'a:reboot']);
    });
    it('cooldown: 9:59 skipped, 10:00 started', async () => {
      const m = mk();
      await m.c.onDisconnected('a', 'unknown');
      m.c.onRecovered('a');
      await m.c.whenIdle('a');
      await m.adv(10 * MIN - 1000);
      expect(await m.c.onDisconnected('a', 'unknown')).toBe('skipped');
      await m.adv(1000);
      expect(await m.c.onDisconnected('a', 'unknown')).toBe('started');
    });
    it('24h window: 23:59 after first attempt exhausted, 24:00 started', async () => {
      const m = mk();
      const t0 = m.st.t;
      for (let i = 0; i < 3; i++) expect(await attempt(m)).toBe('started');
      m.st.t = t0 + 24 * H - 1000;
      expect(await m.c.onDisconnected('a', 'unknown')).toBe('exhausted');
      m.st.t = t0 + 24 * H;
      expect(await m.c.onDisconnected('a', 'unknown')).toBe('started');
    });
  });

  describe('attempt budget', () => {
    it('held, kill switch, isAuto false do not consume budget', async () => {
      const m = mk();
      for (let i = 0; i < 5; i++) {
        m.st.mass = true; expect(await m.c.onDisconnected('a', 'unknown')).toBe('held'); m.st.mass = false;
        expect(await m.c.onDisconnected('a', 'dns_fail')).toBe('held');
        m.st.kill = true; expect(await m.c.onDisconnected('a', 'unknown')).toBe('skipped'); m.st.kill = false;
        m.st.auto = false; expect(await m.c.onDisconnected('a', 'unknown')).toBe('skipped'); m.st.auto = true;
      }
      for (let i = 0; i < 3; i++) expect(await attempt(m)).toBe('started');
      expect(await m.c.onDisconnected('a', 'unknown')).toBe('exhausted');
    });
    it('manualRepair does not consume the budget', async () => {
      const m = mk();
      for (let i = 0; i < 4; i++) {
        const p = m.c.manualRepair('a');
        await m.adv(0);
        await m.adv(5 * MIN);
        await p;
      }
      for (let i = 0; i < 3; i++) expect(await attempt(m)).toBe('started');
      expect(await m.c.onDisconnected('a', 'unknown')).toBe('exhausted');
    });
    it('exhausted wins over cooldown', async () => {
      const m = mk();
      for (let i = 0; i < 3; i++) await attempt(m);
      m.st.t -= 5 * MIN; // inside the cooldown of the 3rd attempt
      expect(await m.c.onDisconnected('a', 'unknown')).toBe('exhausted');
    });
  });

  describe('guard release', () => {
    it('released after restart rejection', async () => {
      const m = mk({ fail: true });
      await m.c.onDisconnected('a', 'unknown');
      await m.adv(5 * MIN);
      await m.c.whenIdle('a');
      await m.adv(10 * MIN);
      m.st.fail = false;
      expect(await m.c.onDisconnected('a', 'unknown')).toBe('started');
    });
    it('not stuck after exhausted', async () => {
      const m = mk();
      for (let i = 0; i < 3; i++) await attempt(m);
      expect(await m.c.onDisconnected('a', 'unknown')).toBe('exhausted');
      await m.adv(24 * H);
      expect(await m.c.onDisconnected('a', 'unknown')).toBe('started');
    });
  });

  it('recovery aborts the wait signal so the timer is cleared', async () => {
    const m = mk();
    await m.c.onDisconnected('a', 'unknown');
    expect(m.signals).toHaveLength(1);
    expect(m.signals[0].aborted).toBe(false);
    m.c.onRecovered('a');
    expect(m.signals[0].aborted).toBe(true);
  });

  it('corrupt attempts JSON is treated as empty with a single log line', async () => {
    const m = mk();
    m.db.prepare('INSERT INTO settings(key, value) VALUES(?, ?)').run('repair_attempts:a', '{not json');
    await expect(m.c.onDisconnected('a', 'unknown')).resolves.toBe('started');
    expect(m.logs).toHaveLength(1);
  });
});

describe('final review I2: ladder steps carry auto/manual mode', () => {
  it('onDisconnected runs steps as auto, manualRepair as manual', async () => {
    const a = mk();
    await a.c.onDisconnected('a', 'earnapp_stopped');
    expect(a.run).toHaveBeenLastCalledWith('a', 'restart_earnapp', 'auto');
    await a.adv(5 * MIN);
    await a.c.whenIdle('a');
    expect(a.run).toHaveBeenLastCalledWith('a', 'reboot', 'auto');
    const m = mk();
    const p = m.c.manualRepair('b');
    await m.adv(0);
    expect(m.run).toHaveBeenLastCalledWith('b', 'restart_earnapp', 'manual');
    await m.adv(5 * MIN);
    await p;
    expect(m.run).toHaveBeenLastCalledWith('b', 'reboot', 'manual');
  });
});

describe('final review I3: reboot only while the station is still bad', () => {
  it.each([['earning'], ['idle']] as const)('manual repair on a %s station: restart only, no reboot after 5 min', async (status) => {
    const m = mk();
    m.st.status = status;
    const p = m.c.manualRepair('a');
    await m.adv(0);
    await m.adv(5 * MIN);
    await p;
    expect(m.calls).toEqual(['a:restart_earnapp']);
    expect(m.notes).toEqual([]);
  });
  it.each([['disconnected'], ['offline']] as const)('still %s after 5 min: reboot', async (status) => {
    const m = mk();
    m.st.status = status;
    await m.c.onDisconnected('a', 'earnapp_stopped');
    await m.adv(5 * MIN);
    await m.c.whenIdle('a');
    expect(m.calls).toEqual(['a:restart_earnapp', 'a:reboot']);
  });
  it('status unknown (station removed): no reboot', async () => {
    const m = mk();
    m.st.status = null;
    await m.c.onDisconnected('a', 'earnapp_stopped');
    await m.adv(5 * MIN);
    await m.c.whenIdle('a');
    expect(m.calls).toEqual(['a:restart_earnapp']);
  });
});

describe('final review minor: exhausted notifies once per 24 h window', () => {
  it('repeated disconnects after the budget is spent notify only once until 24 h passed', async () => {
    const m = mk();
    for (let i = 0; i < 3; i++) {
      await m.c.onDisconnected('a', 'unknown');
      await m.adv(5 * MIN);
      await m.c.whenIdle('a');
      await m.adv(10 * MIN);
    }
    const before = m.notes.length;
    for (let i = 0; i < 4; i++) { expect(await m.c.onDisconnected('a', 'unknown')).toBe('exhausted'); await m.adv(MIN); }
    expect(m.notes.length - before).toBe(1);
    expect(m.notes.at(-1)).toMatch(/habis/);
    await m.adv(24 * H);
    for (let i = 0; i < 3; i++) await m.c.onDisconnected('b', 'unknown'); // other stations unaffected
    expect(m.notes.filter((n) => n.startsWith('a:') && /habis/.test(n))).toHaveLength(1);
  });
});
