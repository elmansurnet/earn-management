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
    const { e, sent } = mk();
    e.report('stb-1', 'disconnected', 'dns_fail');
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
    const { e, sent } = mk();
    e.report('a', 'offline');
    e.report('a', 'offline');
    await e.flush();
    await e.flush();
    expect(sent).toHaveLength(1);
  });
  it('sends recovery after problem', async () => {
    const { e, sent } = mk();
    e.report('a', 'offline');
    await e.flush();
    e.report('a', 'ok');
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
    const { e, send, sent } = mk();
    send.mockRejectedValueOnce(new Error('boom'));
    e.report('a', 'offline', 'reboot');
    await expect(e.flush()).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);
    await e.flush();
    expect(sent).toHaveLength(1);
  });
  it('dailySummary', async () => {
    const { e, sent } = mk();
    await e.dailySummary({ earnedToday: 1.5, online: 40, total: 45 });
    expect(sent[0]).toContain('1.5');
    expect(sent[0]).toContain('40');
    expect(sent[0]).toContain('45');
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
