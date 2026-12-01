import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, deleteStation, getCommand, getCommands, getPresets, LOGOUT_EVENT, reenroll, repair, setCsrf, streamCommands } from './api';
import type { CommandBody, CommandLine } from './types';

const enc = new TextEncoder();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function streamOf(chunks: Uint8Array[], status = 200): Response {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) { if (i < chunks.length) c.enqueue(chunks[i++]!); else c.close(); },
  });
  return new Response(body, { status, headers: { 'content-type': 'application/x-ndjson' } });
}
const text = (...parts: string[]) => parts.map((p) => enc.encode(p));

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  setCsrf(null);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

const headersOf = (call: number) => (fetchMock.mock.calls[call]![1] as RequestInit).headers as Record<string, string>;

describe('api() csrf and 401 handling', () => {
  it('sends x-csrf-token on POST/PUT/DELETE but not on GET', async () => {
    setCsrf('tok');
    fetchMock.mockImplementation(async () => json({}));
    await api('GET', '/api/overview');
    await api('POST', '/api/repair', { targets: ['a'] });
    await api('PUT', '/api/settings', {});
    await api('DELETE', '/api/x');
    expect(headersOf(0)['x-csrf-token']).toBeUndefined();
    for (const n of [1, 2, 3]) expect(headersOf(n)['x-csrf-token']).toBe('tok');
    expect(fetchMock.mock.calls.every((c) => c[0] !== '/api/me')).toBe(true);
  });

  it('lazily fetches the csrf token from /api/me when missing, once', async () => {
    fetchMock.mockImplementation(async (url: string) => (url === '/api/me' ? json({ csrf: 'fresh' }) : json({})));
    await api('POST', '/api/repair', { targets: ['a'] });
    await api('POST', '/api/repair', { targets: ['b'] });
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/me', '/api/repair', '/api/repair']);
    expect(headersOf(1)['x-csrf-token']).toBe('fresh');
    expect(headersOf(2)['x-csrf-token']).toBe('fresh');
  });

  it('401 emits the logout event once, clears csrf and throws ApiError', async () => {
    setCsrf('tok');
    const h = vi.fn();
    window.addEventListener(LOGOUT_EVENT, h);
    fetchMock.mockImplementation(async () => json({ error: 'unauthorized' }, 401));
    await expect(api('GET', '/api/overview')).rejects.toMatchObject({ status: 401 });
    expect(h).toHaveBeenCalledTimes(1);
    // csrf was cleared: the next mutating call must refetch it
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) => (url === '/api/me' ? json({ csrf: 'again' }) : json({})));
    await api('POST', '/api/repair', { targets: ['a'] });
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/me');
    window.removeEventListener(LOGOUT_EVENT, h);
  });

  it('401 from /api/me also emits logout once', async () => {
    const h = vi.fn();
    window.addEventListener(LOGOUT_EVENT, h);
    fetchMock.mockImplementation(async () => json({}, 401));
    await expect(api('POST', '/api/repair', {})).rejects.toBeInstanceOf(ApiError);
    expect(h).toHaveBeenCalledTimes(1);
    window.removeEventListener(LOGOUT_EVENT, h);
  });

  it('non-2xx throws ApiError carrying status and server body', async () => {
    setCsrf('tok');
    fetchMock.mockImplementation(async () => json({ error: 'csrf' }, 403));
    await expect(api('POST', '/api/x', {})).rejects.toMatchObject({ status: 403, message: 'csrf', body: { error: 'csrf' } });
  });
});

describe('streamCommands', () => {
  const body: CommandBody = { targets: ['A', 'B'], spec: { kind: 'preset', name: 'status' }, confirm: 2 };
  const L = (station: string, code = 0): CommandLine => ({ station, result: { exit_code: code, stdout: 'ok', stderr: '', timed_out: false } });
  const collect = async () => { const out: CommandLine[] = []; for await (const l of streamCommands(body)) out.push(l); return out; };
  beforeEach(() => setCsrf('tok'));

  it('sends POST with csrf, json body', async () => {
    fetchMock.mockResolvedValue(streamOf(text(JSON.stringify(L('A')) + '\n')));
    await collect();
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/commands');
    expect(init.method).toBe('POST');
    expect(headersOf(0)['x-csrf-token']).toBe('tok');
    expect(JSON.parse(init.body as string)).toEqual(body);
  });

  it('joins a line split across two chunks', async () => {
    const s = JSON.stringify(L('A')) + '\n';
    fetchMock.mockResolvedValue(streamOf(text(s.slice(0, 20), s.slice(20))));
    expect(await collect()).toEqual([L('A')]);
  });

  it('parses several lines in one chunk', async () => {
    fetchMock.mockResolvedValue(streamOf(text(JSON.stringify(L('A')) + '\n' + JSON.stringify(L('B', 1)) + '\n')));
    expect(await collect()).toEqual([L('A'), L('B', 1)]);
  });

  it('parses a trailing line without newline', async () => {
    fetchMock.mockResolvedValue(streamOf(text(JSON.stringify(L('A')) + '\n' + JSON.stringify(L('B')))));
    expect(await collect()).toEqual([L('A'), L('B')]);
  });

  it('skips empty lines and accepts CRLF endings', async () => {
    fetchMock.mockResolvedValue(streamOf(text('\n', JSON.stringify(L('A')) + '\r\n\r\n', JSON.stringify(L('B')) + '\r\n')));
    expect(await collect()).toEqual([L('A'), L('B')]);
  });

  it('decodes a multi-byte character split across chunks', async () => {
    const line: CommandLine = { station: 'A', result: { exit_code: 0, stdout: 'café ✓ 日本', stderr: '', timed_out: false } };
    const bytes = enc.encode(JSON.stringify(line) + '\n');
    const at = bytes.indexOf(0xe2) + 1; // inside the 3-byte check mark
    fetchMock.mockResolvedValue(streamOf([bytes.slice(0, at), bytes.slice(at)]));
    expect(await collect()).toEqual([line]);
  });

  it('turns an invalid or truncated line into a per-line error and keeps going', async () => {
    fetchMock.mockResolvedValue(streamOf(text(JSON.stringify(L('A')) + '\n', '{"station":"B","res\n', JSON.stringify(L('C')) + '\n', '{"station":"D"')));
    const out = await collect();
    expect(out.map((l) => l.station)).toEqual(['A', '?', 'C', '?']);
    expect(out[1]!.result).toEqual({ error: 'respons tidak valid' });
    expect(out[3]!.result).toEqual({ error: 'respons tidak valid' });
  });

  it('a non-object JSON line is also reported as invalid', async () => {
    fetchMock.mockResolvedValue(streamOf(text('42\n', 'null\n', JSON.stringify(L('A')) + '\n')));
    const out = await collect();
    expect(out.map((l) => l.station)).toEqual(['?', '?', 'A']);
  });

  it('409 throws ApiError carrying status and the server body', async () => {
    fetchMock.mockResolvedValue(json({ error: 'confirmation mismatch', expected: 2 }, 409));
    const err = await collect().catch((e) => e as ApiError);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, body: { error: 'confirmation mismatch', expected: 2 } });
  });

  it('401 on the stream request emits logout', async () => {
    const h = vi.fn();
    window.addEventListener(LOGOUT_EVENT, h);
    fetchMock.mockResolvedValue(json({}, 401));
    await expect(collect()).rejects.toMatchObject({ status: 401 });
    expect(h).toHaveBeenCalledTimes(1);
    window.removeEventListener(LOGOUT_EVENT, h);
  });
});

describe('final review: heartbeat, repair confirm, history, re-enroll', () => {
  beforeEach(() => setCsrf('tok'));
  const L = (station: string): CommandLine => ({ station, result: { exit_code: 0, stdout: 'ok', stderr: '', timed_out: false } });

  it('streamCommands ignores {"heartbeat":true} keep-alive lines', async () => {
    fetchMock.mockResolvedValue(streamOf(text('{"heartbeat":true}\n', JSON.stringify(L('A')) + '\n{"heartbeat":true}\n', '{"heartbeat":true}')));
    const out: CommandLine[] = [];
    for await (const l of streamCommands({ targets: ['A'], spec: { kind: 'preset', name: 'status' } })) out.push(l);
    expect(out).toEqual([L('A')]);
  });

  it('repair sends confirm only when given (bulk), single target without', async () => {
    fetchMock.mockImplementation(async () => json({ started: [] }, 202));
    await repair(['A']);
    await repair(['A', 'B'], 2);
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ targets: ['A'] });
    expect(JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string)).toEqual({ targets: ['A', 'B'], confirm: 2 });
  });

  it('getCommands / getCommand / reenroll hit the right endpoints', async () => {
    fetchMock.mockImplementation(async () => json([]));
    await getCommands(20, 1234);
    await getCommand('abc-1');
    await reenroll('STB 1');
    expect(fetchMock.mock.calls.map((c) => [c[0], (c[1] as RequestInit).method])).toEqual([
      ['/api/commands?limit=20&before=1234', 'GET'], ['/api/commands/abc-1', 'GET'], ['/api/stations/STB%201/reenroll', 'POST'],
    ]);
    expect(headersOf(2)['x-csrf-token']).toBe('tok');
  });

  it('deleteStation sends DELETE with csrf and {confirm, uninstall_agent}', async () => {
    fetchMock.mockImplementation(async () => json({ deleted: true, agentUninstall: 'skipped_offline' }));
    expect(await deleteStation('STB 1', 'STB 1', true)).toEqual({ deleted: true, agentUninstall: 'skipped_offline' });
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect([url, init.method]).toEqual(['/api/stations/STB%201', 'DELETE']);
    expect(JSON.parse(init.body as string)).toEqual({ confirm: 'STB 1', uninstall_agent: true });
    expect(headersOf(0)['x-csrf-token']).toBe('tok');
  });
});

describe('getPresets', () => {
  it('returns labels and the categorized presets', async () => {
    const presets = [{ name: 'reboot', label: 'Reboot perangkat', category: 'Sistem', danger: 'high', description: 'x', timeoutS: 60 }];
    fetchMock.mockImplementation(async () => json({ labels: { reboot: 'Reboot perangkat' }, presets }));
    expect(await getPresets()).toEqual({ labels: { reboot: 'Reboot perangkat' }, presets });
  });

  it('falls back to a flat list (reboot stays high) when the server sends no presets', async () => {
    fetchMock.mockImplementation(async () => json({ labels: { reboot: 'Reboot', status: 'Status' } }));
    const r = await getPresets();
    expect(r.presets.map((p) => [p.name, p.danger])).toEqual([['reboot', 'high'], ['status', 'none']]);
  });
});
