import { describe, it, expect, vi } from 'vitest';
import { AlertEngine } from '../src/alerts/engine.js';
import { TelegramClient } from '../src/alerts/telegram.js';

const H = 3_600_000;
function mk() {
  let t = 1_000_000;
  const sent: string[] = [];
  const send = vi.fn(async (s: string) => { sent.push(s); });
  const e = new AlertEngine({ send, windowMs: 120_000, groupMin: 5, now: () => t });
  return { e, sent, send, adv: (ms: number) => { t += ms; } };
}

describe('AlertEngine', () => {
  it('single problem message has name and cause', async () => {
    const { e, sent, adv } = mk();
    e.report('stb-1', 'disconnected', 'dns_fail');
    adv(120_000);
    await e.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('stb-1');
    expect(sent[0]).toContain('dns_fail');
  });
  it('groups 6 problems into one message', async () => {
    const { e, sent } = mk();
    for (let i = 1; i <= 6; i++) e.report('s' + i, 'offline');
    await e.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('6 STB');
  });
  it('lists at most 10 names then dan M lainnya', async () => {
    const { e, sent } = mk();
    for (let i = 1; i <= 12; i++) e.report('s' + i, 'offline');
    await e.flush();
    expect(sent[0]).toContain('dan 2 lainnya');
  });
  it('dedupes repeated problem', async () => {
    const { e, sent, adv } = mk();
    e.report('a', 'offline');
    e.report('a', 'offline');
    adv(120_000);
    await e.flush();
    await e.flush();
    expect(sent).toHaveLength(1);
  });
  it('sends recovery after problem', async () => {
    const { e, sent, adv } = mk();
    e.report('a', 'offline');
    adv(120_000);
    await e.flush();
    e.report('a', 'ok');
    adv(120_000);
    await e.flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('pulih');
    expect(sent[1]).toContain('a');
  });
  it('ok without prior problem is ignored', async () => {
    const { e, sent } = mk();
    e.report('a', 'ok');
    await e.flush();
    expect(sent).toHaveLength(0);
  });
  it('sessionExpired once per 6 hours', async () => {
    const { e, sent, adv } = mk();
    e.sessionExpired();
    e.sessionExpired();
    await e.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Sesi EarnApp kedaluwarsa');
    adv(5 * H);
    e.sessionExpired();
    await e.flush();
    expect(sent).toHaveLength(1);
    adv(1.1 * H);
    e.sessionExpired();
    await e.flush();
    expect(sent).toHaveLength(2);
  });
  it('keeps messages when send throws and retries', async () => {
    const { e, send, sent, adv } = mk();
    send.mockRejectedValueOnce(new Error('boom'));
    e.report('a', 'offline', 'reboot');
    adv(120_000);
    await expect(e.flush()).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);
    await e.flush();
    expect(sent).toHaveLength(1);
  });
  it('dailySummary', async () => {
    const { e, sent } = mk();
    await e.dailySummary({ earnedYesterday: 1.5, dayStart: '07:15', online: 40, total: 45 });
    expect(sent[0]).toContain('1.5');
    expect(sent[0]).toContain('Pendapatan kemarin (07:15–07:15)');
    expect(sent[0]).toContain('40');
    expect(sent[0]).toContain('45');
  });
});

describe('AlertEngine debounce and grouping', () => {
  const W = 120_000;
  it('ramp: 3 held, then 5 grouped into one', async () => {
    const { e, sent, adv } = mk();
    for (const n of ['a', 'b', 'c']) e.report(n, 'offline');
    adv(30_000);
    await e.flush();
    expect(sent).toHaveLength(0);
    adv(30_000);
    e.report('d', 'offline'); e.report('e', 'offline');
    await e.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('5 STB');
  });
  it('3 problems: nothing at 30s, 3 individual once aged', async () => {
    const { e, sent, adv } = mk();
    for (const n of ['a', 'b', 'c']) e.report(n, 'offline');
    adv(30_000);
    await e.flush();
    expect(sent).toHaveLength(0);
    adv(W - 30_000);
    await e.flush();
    expect(sent).toHaveLength(3);
  });
  it('backlog of 8 after failed sends is grouped', async () => {
    const { e, sent, send, adv } = mk();
    send.mockRejectedValue(new Error('down'));
    for (let i = 0; i < 8; i++) e.report('s' + i, 'offline');
    adv(10 * W);
    await e.flush();
    expect(sent).toHaveLength(0);
    send.mockImplementation(async (s: string) => { sent.push(s); });
    await e.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('8 STB');
  });
  it('boundary 4 held vs 5 grouped', async () => {
    const a = mk();
    for (let i = 0; i < 4; i++) a.e.report('s' + i, 'offline');
    await a.e.flush();
    expect(a.sent).toHaveLength(0);
    const b = mk();
    for (let i = 0; i < 5; i++) b.e.report('s' + i, 'offline');
    await b.e.flush();
    expect(b.sent).toHaveLength(1);
  });
  it('exact windowMs edge', async () => {
    const { e, sent, adv } = mk();
    e.report('a', 'offline');
    adv(W - 1);
    await e.flush();
    expect(sent).toHaveLength(0);
    adv(1);
    await e.flush();
    expect(sent).toHaveLength(1);
  });
  it('recoveries grouped at 5', async () => {
    const { e, sent, adv } = mk();
    for (let i = 0; i < 5; i++) e.report('s' + i, 'offline');
    await e.flush();
    for (let i = 0; i < 5; i++) e.report('s' + i, 'ok');
    adv(W);
    await e.flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('5 STB pulih');
  });
  it('drops stale recovery when station goes down again', async () => {
    const { e, sent, adv } = mk();
    e.report('a', 'offline');
    adv(W);
    await e.flush();
    e.report('a', 'ok');
    e.report('a', 'offline');
    adv(W);
    await e.flush();
    expect(sent).toHaveLength(2);
    expect(sent.some((m, i) => i > 0 && m.includes('pulih'))).toBe(false);
  });
  it('lastSession stamped only on delivery', async () => {
    const { e, sent, send } = mk();
    send.mockRejectedValueOnce(new Error('x'));
    e.sessionExpired();
    await e.flush();
    expect(sent).toHaveLength(0);
    await e.flush();
    expect(sent).toHaveLength(1);
  });
  it('dailySummary does not throw and retries', async () => {
    const { e, sent, send } = mk();
    send.mockRejectedValueOnce(new Error('x'));
    await expect(e.dailySummary({ earnedYesterday: 2, dayStart: '07:15', online: 1, total: 3 })).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);
    await e.flush();
    expect(sent).toHaveLength(1);
  });
});

describe('TelegramClient', () => {
  it('posts to sendMessage with chat_id', async () => {
    const f = vi.fn(async () => new Response('{}', { status: 200 }));
    await new TelegramClient('TOK', '42', f as any).send('hi');
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://api.telegram.org/botTOK/sendMessage');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ chat_id: '42', text: 'hi' });
  });
  it('throws on non-200 without token', async () => {
    const f = vi.fn(async () => new Response('bad', { status: 401 }));
    const err = await new TelegramClient('SECRETTOK', '42', f as any).send('x').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toContain('401');
    expect(String(err.message)).not.toContain('SECRETTOK');
  });
  it('network error does not leak token', async () => {
    const f = vi.fn(async () => { throw new Error('fail https://api.telegram.org/botSECRETTOK/sendMessage'); });
    const err = await new TelegramClient('SECRETTOK', '42', f as any).send('x').catch((e) => e);
    expect(String(err.message)).not.toContain('SECRETTOK');
  });
});

describe('final review minor: Telegram fetch timeout', () => {
  it('a hung request is aborted after the timeout instead of stalling every later alert', async () => {
    let signal: AbortSignal | undefined;
    const hung = (_u: string, init: { signal?: AbortSignal }) => new Promise<{ status: number }>((_r, rej) => {
      signal = init.signal;
      init.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    });
    // Structural guard: the request never settles by itself, so rejecting at all proves the abort
    // timer fired (a generous wall-clock bound only catches a broken timer, never machine load).
    const t0 = performance.now();
    await expect(new TelegramClient('TOK', '42', hung as any, 50).send('x')).rejects.toThrow(/Telegram send failed/);
    expect(signal?.aborted).toBe(true);
    expect(performance.now() - t0).toBeLessThan(20_000);
  }, 30_000);
  it('defaults to a 10 s timeout signal', async () => {
    let signal: AbortSignal | undefined;
    await new TelegramClient('TOK', '42', (async (_u: string, init: { signal?: AbortSignal }) => { signal = init.signal; return { status: 200 }; }) as any).send('x');
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe('AlertEngine.reportLink', () => {
  it('single backup then return: both messages after the window, Indonesian text with ssid', async () => {
    const { e, sent, adv } = mk();
    e.reportLink('stb-1', 'backup_wifi', 'WIFI-B');
    await e.flush();
    expect(sent).toHaveLength(0);
    adv(120_000);
    await e.flush();
    expect(sent).toEqual([expect.stringContaining('pindah ke Wi-Fi backup')]);
    expect(sent[0]).toContain('stb-1');
    expect(sent[0]).toContain('WIFI-B');
    e.reportLink('stb-1', 'primary');
    adv(120_000);
    await e.flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('kembali ke jalur utama');
  });
  it('dedupes repeats, groups >= 5, and a return before sending cancels silently', async () => {
    const { e, sent, adv } = mk();
    e.reportLink('a', 'backup_wifi'); e.reportLink('a', 'backup_wifi');
    e.reportLink('a', 'primary'); // unsent -> cancelled
    adv(120_000);
    await e.flush();
    expect(sent).toHaveLength(0);
    for (let i = 1; i <= 6; i++) e.reportLink('s' + i, 'backup_wifi');
    await e.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('6 STB');
    expect(sent[0]).toContain('Wi-Fi backup');
  });
  it('a non-backup mode for an unreported station is ignored; does not mix with problem grouping', async () => {
    const { e, sent, adv } = mk();
    e.reportLink('x', 'failover');
    e.report('p', 'offline');
    e.reportLink('b', 'backup_wifi');
    adv(120_000);
    await e.flush();
    expect(sent).toHaveLength(2);
    expect(sent.some((s) => s.includes('bermasalah') && s.includes('p'))).toBe(true);
    expect(sent.some((s) => s.includes('Wi-Fi backup') && s.includes('b'))).toBe(true);
  });
});

describe('fix wave S4: reportLink state is tracked even while notifications are off', () => {
  function mkGate() {
    let t = 1_000_000;
    let enabled = true;
    const sent: string[] = [];
    const e = new AlertEngine({ send: async (s) => { sent.push(s); }, windowMs: 120_000, groupMin: 5, now: () => t, linkNotify: () => enabled });
    return { e, sent, adv: (ms: number) => { t += ms; }, set: (v: boolean) => { enabled = v; } };
  }

  it('off -> back to primary -> on: a later backup switch is notified (no stale dedupe)', async () => {
    const { e, sent, adv, set } = mkGate();
    e.reportLink('a', 'backup_wifi', 'BK');
    adv(120_000); await e.flush();
    expect(sent).toEqual([expect.stringContaining('pindah ke Wi-Fi backup')]);
    set(false);
    e.reportLink('a', 'primary');
    adv(120_000); await e.flush();
    expect(sent).toHaveLength(1); // nothing sent while disabled
    set(true);
    e.reportLink('a', 'backup_wifi', 'BK');
    adv(120_000); await e.flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('pindah ke Wi-Fi backup');
  });

  it('while disabled nothing is sent (also notices queued before disabling); after re-enabling only new transitions notify', async () => {
    const { e, sent, adv, set } = mkGate();
    e.reportLink('a', 'backup_wifi');
    set(false);
    adv(120_000); await e.flush();
    e.reportLink('b', 'backup_wifi');
    adv(120_000); await e.flush();
    expect(sent).toEqual([]);
    set(true);
    adv(120_000); await e.flush();
    expect(sent).toEqual([]); // the dropped notices do not come back
    e.reportLink('a', 'primary'); // its switch was never announced -> no "kembali" either
    e.reportLink('c', 'backup_wifi');
    adv(120_000); await e.flush();
    expect(sent).toEqual([expect.stringMatching(/STB c pindah ke Wi-Fi backup/)]);
  });

  it('"kembali ke jalur utama" only for primary/wired; failover/tether get a distinct message; unknown sends nothing', async () => {
    const { e, sent, adv } = mkGate();
    for (const s of ['p', 'w', 'f', 't', 'u']) e.reportLink(s, 'backup_wifi');
    adv(120_000); await e.flush();
    expect(sent).toHaveLength(1); // grouped (5)
    sent.length = 0;
    e.reportLink('p', 'primary');
    adv(1); await e.flush();
    e.reportLink('w', 'wired');
    e.reportLink('f', 'failover');
    e.reportLink('t', 'tether');
    e.reportLink('u', 'unknown');
    adv(120_000); await e.flush();
    expect(sent.sort()).toEqual([
      'STB f mode jaringan berubah: failover',
      'STB p kembali ke jalur utama',
      'STB t mode jaringan berubah: tether',
      'STB w kembali ke jalur utama',
    ]);
    // unknown cleared the state: a new backup switch for u is notified again
    e.reportLink('u', 'backup_wifi');
    adv(120_000); await e.flush();
    expect(sent.at(-1)).toBe('STB u pindah ke Wi-Fi backup');
  });

  it('groups >= 5 distinct-mode changes into one message', async () => {
    const { e, sent, adv } = mkGate();
    for (let i = 1; i <= 5; i++) e.reportLink('s' + i, 'backup_wifi');
    await e.flush();
    sent.length = 0;
    for (let i = 1; i <= 5; i++) e.reportLink('s' + i, 'failover');
    await e.flush();
    expect(sent).toEqual([expect.stringMatching(/^5 STB mode jaringan berubah: s1 \(failover\)/)]);
  });
});
