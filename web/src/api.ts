import type { CommandBody, CommandLine, Overview } from './types';

export const LOGOUT_EVENT = 'earnapp:logout';

/** CSRF token lives in memory only (never localStorage); the session itself is an HttpOnly cookie. */
let csrf: string | null = null;
export const setCsrf = (t: string | null): void => { csrf = t; };

export class ApiError extends Error {
  constructor(public status: number, message: string, public body?: unknown) { super(message); }
}

function emitLogout(): void {
  csrf = null;
  window.dispatchEvent(new Event(LOGOUT_EVENT));
}

/** Redirect to /login whenever the API reports the session is gone. */
export function redirectOnLogout(): () => void {
  const h = () => { if (window.location.pathname !== '/login') window.location.assign('/login'); };
  window.addEventListener(LOGOUT_EVENT, h);
  return () => window.removeEventListener(LOGOUT_EVENT, h);
}

async function ensureCsrf(): Promise<string> {
  if (csrf) return csrf;
  const r = await fetch('/api/me', { credentials: 'same-origin' });
  if (r.status === 401) { emitLogout(); throw new ApiError(401, 'unauthorized'); }
  if (!r.ok) throw new ApiError(r.status, 'cannot fetch csrf');
  csrf = ((await r.json()) as { csrf: string }).csrf;
  return csrf;
}

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (method !== 'GET') headers['x-csrf-token'] = await ensureCsrf();
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(path, {
    method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (r.status === 401) { emitLogout(); throw new ApiError(401, 'unauthorized'); }
  if (!r.ok) {
    let parsed: unknown;
    try { parsed = await r.json(); } catch { /* not json */ }
    const msg = (parsed as { error?: string } | undefined)?.error ?? `HTTP ${r.status}`;
    throw new ApiError(r.status, msg, parsed);
  }
  return r;
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await send(method, path, body);
  if (r.status === 204) return undefined as T;
  return (await r.json()) as T;
}

export const getOverview = () => api<Overview>('GET', '/api/overview');
export const getPresets = () => api<Record<string, string>>('GET', '/api/presets');
export const repair = (targets: string[]) => api<{ started: string[] }>('POST', '/api/repair', { targets });
export const logout = () => api<void>('POST', '/api/logout');

/** POST /api/commands; yields one parsed NDJSON line per target as they arrive. */
export async function* streamCommands(body: CommandBody): AsyncGenerator<CommandLine> {
  const r = await send('POST', '/api/commands', body);
  if (!r.body) return;
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    buf += dec.decode(value, { stream: !done });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) yield parseLine(line);
    }
    if (done) break;
  }
  if (buf.trim()) yield parseLine(buf.trim());
}

/** One bad line must not abort the stream: report it as a per-line error and carry on. */
function parseLine(line: string): CommandLine {
  try {
    const v = JSON.parse(line) as CommandLine | null;
    if (v && typeof v === 'object' && typeof v.station === 'string' && v.result && typeof v.result === 'object') return v;
  } catch { /* fall through */ }
  return { station: '?', result: { error: 'respons tidak valid' } };
}
