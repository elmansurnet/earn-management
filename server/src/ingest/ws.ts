import type http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { Database } from 'better-sqlite3';
import { parseAgentMessage, type Hello } from '../protocol.js';
import type { Bus } from '../bus.js';

const MAX_AGE_MS = 7 * 24 * 3600_000;
const MAX_FUTURE_MS = 5 * 60_000;
const MAX_PAYLOAD = 1024 * 1024;
const DEFAULT_HELLO_TIMEOUT_MS = 10_000;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
/** Keep the agent's own ts (backfill) when plausible, else use server receive time. */
export const resolveTs = (ts: number, now: number): number =>
  Number.isFinite(ts) && ts >= now - MAX_AGE_MS && ts <= now + MAX_FUTURE_MS ? Math.trunc(ts) : now;

/** Connected, authenticated agent sockets by station name. */
const connected = new Map<string, WebSocket>();

/** Send a JSON message to a connected station. Returns false when it is not connected. */
export function sendToStation(station: string, msg: object): boolean {
  const ws = connected.get(station);
  if (!ws || ws.readyState !== ws.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

export function attachIngest(server: http.Server, db: Database, bus: Bus, opts: { helloTimeoutMs?: number } = {}): WebSocketServer {
  const helloTimeoutMs = opts.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });

  server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/agent') return; // raw path, same exact check as the browser-socket dispatcher (which 404s the rest)
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws));
  });

  const getStation = db.prepare('SELECT id, token_hash FROM stations WHERE name = ?');
  const getEnroll = db.prepare("SELECT value FROM settings WHERE key = 'enroll_token'");
  const setEnroll = db.prepare("UPDATE settings SET value = ? WHERE key = 'enroll_token'");

  /** Stored as `sha256:<hex>`. A legacy plaintext value is hashed in place on first read. */
  function enrollHash(): string | null {
    const v = (getEnroll.get() as { value: string | null } | undefined)?.value;
    if (!v) return null;
    if (/^sha256:[0-9a-f]{64}$/.test(v)) return v.slice(7);
    const h = sha256(v);
    setEnroll.run(`sha256:${h}`);
    return h;
  }
  const insStation = db.prepare('INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES (?,?,?)');
  const updUuid = db.prepare('UPDATE stations SET earnapp_uuid = ? WHERE id = ?');
  const insSample = db.prepare(
    `INSERT OR REPLACE INTO samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s)
     VALUES (?,?,?,?,?,?,?,?,?)`);
  const openIp = db.prepare('SELECT rowid AS id, ip FROM ip_history WHERE station_id = ? AND to_ts IS NULL ORDER BY from_ts DESC LIMIT 1');
  const closeIp = db.prepare('UPDATE ip_history SET to_ts = ? WHERE rowid = ?');
  const insIp = db.prepare('INSERT INTO ip_history(station_id, ip, from_ts) VALUES (?,?,?)');
  const insEvent = db.prepare('INSERT INTO events(station_id, ts, kind, detail) VALUES (?,?,?,?)');

  function authenticate(h: Hello): number | null {
    const hash = sha256(h.token);
    const row = getStation.get(h.station) as { id: number; token_hash: string } | undefined;
    if (row) {
      if (!safeEqualHex(row.token_hash, hash)) return null;
      updUuid.run(h.earnapp_uuid, row.id);
      return row.id;
    }
    const enroll = enrollHash();
    if (!enroll || !safeEqualHex(enroll, hash)) return null;
    return Number(insStation.run(h.station, h.earnapp_uuid, hash).lastInsertRowid);
  }

  function onConnection(ws: WebSocket): void {
    let stationId: number | null = null;
    let stationName: string | null = null;
    const reject = () => ws.close(4401, 'unauthorized');
    const helloTimer = setTimeout(() => { if (stationId === null) reject(); }, helloTimeoutMs);

    ws.on('message', (data) => {
      try {
        handle(data);
      } catch {
        ws.terminate();
      }
    });

    function handle(data: RawData): void {
      let msg;
      try {
        msg = parseAgentMessage(data.toString());
      } catch {
        if (stationId === null) reject();
        return;
      }
      const now = Date.now();
      if (stationId === null) {
        if (msg.t !== 'hello') return reject();
        const id = authenticate(msg);
        if (id === null) return reject();
        stationId = id;
        stationName = msg.station;
        const old = connected.get(msg.station);
        connected.set(msg.station, ws);
        if (old && old !== ws) old.close(4000, 'replaced');
        bus.emit('station_connected', id);
        return;
      }
      switch (msg.t) {
        case 'hello':
          if (msg.station) {
            const row = getStation.get(msg.station) as { id: number } | undefined;
            if (row?.id === stationId) updUuid.run(msg.earnapp_uuid, stationId);
          }
          break;
        case 'sample': {
          const sts = resolveTs(msg.ts, now);
          insSample.run(stationId, sts, msg.cpu_pct, msg.temp_c, msg.uptime_s, msg.local_ip, msg.public_ip,
            msg.earnapp_active ? 1 : 0, msg.earnapp_since_s);
          if (msg.public_ip) {
            const cur = openIp.get(stationId) as { id: number; ip: string } | undefined;
            if (!cur || cur.ip !== msg.public_ip) {
              if (cur) closeIp.run(sts, cur.id);
              insIp.run(stationId, msg.public_ip, sts);
            }
          }
          bus.emit('sample', stationId, msg);
          break;
        }
        case 'event':
          insEvent.run(stationId, resolveTs(msg.ts, now), msg.kind, msg.detail);
          bus.emit('agent_event', stationId, msg);
          break;
        case 'cmd_result': bus.emit('cmd_result', stationId, msg); break;
        case 'pty_data': bus.emit('pty_data', stationId, msg); break;
        default: break;
      }
    }

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (stationName === null || stationId === null) return;
      // Only the socket still registered for this station may unregister it / report it offline.
      if (connected.get(stationName) !== ws) return;
      connected.delete(stationName);
      bus.emit('station_disconnected', stationId);
    });
    ws.on('error', () => ws.terminate());
  }
  return wss;
}
