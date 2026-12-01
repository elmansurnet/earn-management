import type http from 'node:http';
import { STATUS_CODES } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { Database } from 'better-sqlite3';
import type { Bus } from '../bus.js';
import type { SessionStore } from '../auth/session.js';
import { TerminalBridge, type StationSend } from '../commands/terminal.js';
import type { PtyStream } from '../commands/breakglass.js';
import type { Audit } from '../audit.js';
import type { LiveHub } from './live.js';
import type { Overview } from './types.js';

export const SESSION_COOKIE = 'sid';
export const AGENT_PATH = '/agent';
const STATION_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface SocketDeps {
  db: Database;
  bus: Bus;
  sessions: SessionStore;
  live: LiveHub;
  stationSend: StationSend;
  openBreakGlass: (station: string) => PtyStream;
  audit: (a: Audit) => void;
  overview: () => Overview;
  trustProxy: boolean;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k || k in out) continue;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore malformed */ }
  }
  return out;
}

function refuse(socket: Duplex, code: number): void {
  socket.write(`HTTP/1.1 ${code} ${STATUS_CODES[code]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/** Same-origin check against cross-site WebSocket hijacking (browsers always send Origin). */
function originOk(req: http.IncomingMessage, trustProxy: boolean): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser client; the session cookie is still required
  const fwd = trustProxy ? req.headers['x-forwarded-host'] : undefined;
  const host = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim() || req.headers.host;
  try { return new URL(origin).host === host; } catch { return false; }
}

type Route = { kind: 'live' } | { kind: 'terminal' | 'breakglass'; station: string };

function route(path: string): Route | null {
  if (path === '/live') return { kind: 'live' };
  const m = /^\/(terminal|breakglass)\/([^/]+)$/.exec(path);
  if (!m) return null;
  // No decoding: exactly one spelling per route.
  return { kind: m[1] as 'terminal' | 'breakglass', station: m[2]! };
}

/** Text frames carry JSON control messages: {t:'resize',cols,rows} or {t:'data',data}. Binary frames are raw input. */
function onInput(data: RawData, isBinary: boolean, write: (b: Buffer) => void, resize: (c: number, r: number) => void): void {
  const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
  if (isBinary) { write(buf); return; }
  let m: { t?: unknown; cols?: unknown; rows?: unknown; data?: unknown };
  try { m = JSON.parse(buf.toString()); } catch { return; }
  if (m.t === 'resize' && Number.isInteger(m.cols) && Number.isInteger(m.rows)) {
    const c = m.cols as number, r = m.rows as number;
    if (c > 0 && c <= 1000 && r > 0 && r <= 1000) resize(c, r);
  } else if (m.t === 'data' && typeof m.data === 'string') {
    write(Buffer.from(m.data));
  }
}

const dims = (v: string | null, def: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 1000 ? n : def;
};

/**
 * Browser WebSockets on the shared HTTP server: /live, /terminal/:station, /breakglass/:station.
 * Every upgrade needs a valid session cookie (401) and a same-origin Origin header (403).
 * `/agent` is left to the ingest handler; any other path is refused with 404.
 */
export function attachBrowserSockets(server: http.Server, d: SocketDeps): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const bridge = new TerminalBridge(d.bus, d.stationSend);
  const stationId = d.db.prepare('SELECT id FROM stations WHERE name=?');

  server.on('upgrade', (req, socket, head) => {
    // Raw path, never normalized (`/x/../agent` is not `/agent`); must match ingest's check exactly.
    const raw = req.url ?? '';
    const q = raw.indexOf('?');
    const path = q < 0 ? raw : raw.slice(0, q);
    const query = new URLSearchParams(q < 0 ? '' : raw.slice(q + 1));
    if (path === AGENT_PATH) return; // claimed by the agent ingest handler
    const r = route(path);
    if (!r) return refuse(socket, 404);
    const sid = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!sid || !d.sessions.get(sid)) return refuse(socket, 401);
    if (!originOk(req, d.trustProxy)) return refuse(socket, 403);
    let id: number | undefined;
    if (r.kind !== 'live') {
      if (!STATION_RE.test(r.station)) return refuse(socket, 400);
      id = (stationId.get(r.station) as { id: number } | undefined)?.id;
      if (id === undefined) return refuse(socket, 404);
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => ws.terminate());
      if (r.kind === 'live') return onLive(ws, () => !!d.sessions.get(sid));
      // Long-lived shells end with the session.
      const alive = () => {
        if (d.sessions.get(sid)) return true;
        ws.close(4401, 'session expired');
        return false;
      };
      if (r.kind === 'terminal') onTerminal(ws, r.station, id!, query, alive);
      else onBreakGlass(ws, r.station, alive);
    });
  });

  function onLive(ws: WebSocket, alive: () => boolean): void {
    d.live.add(ws, alive);
    try { ws.send(JSON.stringify({ type: 'overview', data: d.overview() })); } catch { ws.close(1011, 'overview failed'); }
  }

  function onTerminal(ws: WebSocket, station: string, id: number, query: URLSearchParams, alive: () => boolean): void {
    let t;
    try {
      t = bridge.open(station, id, dims(query.get('cols'), 80), dims(query.get('rows'), 24));
    } catch (e) {
      ws.send(`terminal not available: ${(e as Error).message}`);
      ws.close(1011, 'unavailable');
      return;
    }
    const term = t;
    d.audit({ action: 'terminal_open', detail: { station } });
    term.onData((b) => { if (ws.readyState === ws.OPEN) ws.send(b, { binary: true }); });
    const onGone = (sid: number) => {
      if (sid !== id) return;
      if (ws.readyState === ws.OPEN) ws.send('station disconnected');
      ws.close(1011, 'station disconnected');
    };
    d.bus.on('station_disconnected', onGone);
    // A deleted station's agent socket closes without station_disconnected: end the session too.
    const onDeleted = (sid: number) => {
      if (sid !== id) return;
      if (ws.readyState === ws.OPEN) ws.send('STB dihapus');
      ws.close(1011, 'station removed');
    };
    d.bus.on('station_deleted', onDeleted);
    // The agent ended the shell (exit or its own timeout): tell the browser and close normally.
    term.onClose(() => {
      if (ws.readyState === ws.OPEN) ws.send('sesi terminal selesai');
      ws.close(1000, 'ended');
    });
    ws.on('message', (data, isBinary) => { if (alive()) onInput(data, isBinary, term.write, term.resize); });
    ws.on('close', () => {
      d.bus.off('station_disconnected', onGone);
      d.bus.off('station_deleted', onDeleted);
      term.close();
      d.audit({ action: 'terminal_close', detail: { station } });
    });
  }

  function onBreakGlass(ws: WebSocket, station: string, alive: () => boolean): void {
    let p: PtyStream;
    try {
      p = d.openBreakGlass(station);
    } catch (e) {
      ws.send(`break-glass not available: ${(e as Error).message}`);
      ws.close(1011, 'unavailable');
      return;
    }
    d.audit({ action: 'breakglass_open', detail: { station } });
    let exited = false;
    p.onData((b) => { if (ws.readyState === ws.OPEN) ws.send(b, { binary: true }); });
    p.onExit((code, error) => {
      exited = true;
      if (ws.readyState === ws.OPEN) {
        ws.send(error ? `tailscale not available: ${error.message}` : `session ended (exit code ${code ?? 'unknown'})`);
        ws.close(1000, 'ended');
      }
    });
    ws.on('message', (data, isBinary) => { if (alive()) onInput(data, isBinary, (b) => p.write(b), (c, r) => p.resize(c, r)); });
    ws.on('close', () => {
      if (!exited) p.close();
      d.audit({ action: 'breakglass_close', detail: { station } });
    });
  }

  return wss;
}

/**
 * Terminates every client of `wss` and resolves once their 'close' handlers have run (capped at
 * `capMs`), so handlers that still write (audit) run before the DB is closed. Used on shutdown:
 * upgraded sockets are not tracked by the HTTP server and would keep it open.
 */
export function closeSockets(wss: WebSocketServer, capMs = 1000): Promise<void> {
  const clients = [...wss.clients];
  const closed = clients.map((ws) => new Promise<void>((r) => {
    if (ws.readyState === ws.CLOSED) return r();
    ws.once('close', () => r());
  }));
  for (const ws of clients) ws.terminate();
  wss.close();
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<void>((r) => { timer = setTimeout(r, capMs); });
  return Promise.race([Promise.all(closed).then(() => {}), cap]).finally(() => clearTimeout(timer));
}
