import type { PresetInfo, AuditEntry, CommandBody, CommandDetail, CommandLine, CommandSummary, Overview, SettingsPatch, SettingsView, StationDetail } from './types';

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
/** The server answers {labels, presets}; an older server without `presets` gets a flat fallback list. */
export async function getPresets(): Promise<{ labels: Record<string, string>; presets: PresetInfo[] }> {
  const r = await api<{ labels: Record<string, string>; presets?: PresetInfo[] }>('GET', '/api/presets');
  const presets = r.presets ?? Object.entries(r.labels).map(([name, label]): PresetInfo => ({
    name, label, category: 'Sistem', danger: name === 'reboot' ? 'high' : 'none', description: label, timeoutS: 60,
  }));
  return { labels: r.labels, presets };
}
/** More than one target needs `confirm` = the count the owner typed (server answers 409 otherwise). */
export const repair = (targets: string[], confirm?: number) =>
  api<{ started: string[] }>('POST', '/api/repair', confirm === undefined ? { targets } : { targets, confirm });
export const getCommands = (limit: number, before?: number) =>
  api<CommandSummary[]>('GET', `/api/commands?limit=${limit}${before === undefined ? '' : `&before=${before}`}`);
export const getCommand = (id: string) => api<CommandDetail>('GET', `/api/commands/${encodeURIComponent(id)}`);
/** Lets the shared enroll token enroll this STB once more (agent reinstall); its current token stops working. */
export const reenroll = (name: string) => api<{ ok: true }>('POST', `/api/stations/${encodeURIComponent(name)}/reenroll`);
/** Per-station maintenance: alerts and auto repair are paused for `minutes` (15-720, default 60). */
export const startMaintenance = (name: string, minutes?: number) =>
  api<{ maintenanceUntil: number }>('POST', `/api/stations/${encodeURIComponent(name)}/maintenance`, minutes === undefined ? {} : { minutes });
export const endMaintenance = (name: string) => api<void>('DELETE', `/api/stations/${encodeURIComponent(name)}/maintenance`);
export type AgentUninstall = 'ok' | 'failed' | 'skipped_offline' | 'not_requested';
/** Permanent delete; `confirm` is the name the owner typed (the server answers 400 unless it equals `name`). */
export const deleteStation = (name: string, confirm: string, uninstallAgent: boolean) =>
  api<{ deleted: true; agentUninstall: AgentUninstall }>('DELETE', `/api/stations/${encodeURIComponent(name)}`, { confirm, uninstall_agent: uninstallAgent });
export const logout = () => api<void>('POST', '/api/logout');
export const getStation = (name: string) => api<StationDetail>('GET', `/api/stations/${encodeURIComponent(name)}`);
export const getSettings = () => api<SettingsView>('GET', '/api/settings');
export const putSettings = (patch: SettingsPatch) => api<SettingsView>('PUT', '/api/settings', patch);
export const getAudit = (limit: number, before?: number) =>
  api<AuditEntry[]>('GET', `/api/audit?limit=${limit}${before === undefined ? '' : `&before=${before}`}`);

/** Not via send(): a 401 here means wrong credentials, not an expired session, so it must not emit the logout event. */
export async function login(password: string, totp: string): Promise<void> {
  const r = await fetch('/api/login', {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password, totp }),
  });
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try { msg = ((await r.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new ApiError(r.status, msg);
  }
  csrf = ((await r.json()) as { csrf: string }).csrf;
}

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
      if (line && !isHeartbeat(line)) yield parseLine(line);
    }
    if (done) break;
  }
  const rest = buf.trim();
  if (rest && !isHeartbeat(rest)) yield parseLine(rest);
}

/** The server writes {"heartbeat":true} every 15 s so proxies keep a slow stream open. */
function isHeartbeat(line: string): boolean {
  try { return (JSON.parse(line) as { heartbeat?: unknown } | null)?.heartbeat === true; } catch { return false; }
}

/** One bad line must not abort the stream: report it as a per-line error and carry on. */
function parseLine(line: string): CommandLine {
  try {
    const v = JSON.parse(line) as CommandLine | null;
    if (v && typeof v === 'object' && typeof v.station === 'string' && v.result && typeof v.result === 'object') return v;
  } catch { /* fall through */ }
  return { station: '?', result: { error: 'respons tidak valid' } };
}
