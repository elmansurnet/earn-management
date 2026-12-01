import type http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { Database } from 'better-sqlite3';
import { recordLink } from '../analytics/linkMode.js';
import { setStationUuid } from '../earnapp/uuidHistory.js';
import { parseAgentMessage, parseLink, type Enrolled, type Hello } from '../protocol.js';
import type { Bus } from '../bus.js';

const MAX_AGE_MS = 7 * 24 * 3600_000;
const MAX_FUTURE_MS = 5 * 60_000;
const MAX_PAYLOAD = 1024 * 1024;
const DEFAULT_HELLO_TIMEOUT_MS = 10_000;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
/** Same rule as the browser socket routes and the API (spec: station names are path-safe). */
export const STATION_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** token_hash value meaning "the enroll token may re-enroll this station once" (set from the UI). */
export const REENROLL = '';

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
const inWindow = (ts: number, now: number) => ts >= now - MAX_AGE_MS && ts <= now + MAX_FUTURE_MS;
/**
 * Keep the agent's own ts (epoch MILLISECONDS; backfill) when plausible, else use server receive
 * time. Liberal acceptance: a value below 1e12 that lands in the window once multiplied by 1000
 * is an agent sending Unix seconds; it is converted (and reported via `onSeconds`).
 */
export const resolveTs = (ts: number, now: number, onSeconds?: () => void): number => {
  if (!Number.isFinite(ts)) return now;
  if (inWindow(ts, now)) return Math.trunc(ts);
  if (ts > 0 && ts < 1e12 && inWindow(ts * 1000, now)) { onSeconds?.(); return Math.trunc(ts * 1000); }
  return now;
};

/** Connected, authenticated agent sockets by station name. */
const connected = new Map<string, WebSocket>();
/** Sockets closed by closeStation: their remaining frames are dropped. */
const removed = new WeakSet<WebSocket>();

/** Send a JSON message to a connected station. Returns false when it is not connected. */
export function sendToStation(station: string, msg: object): boolean {
  const ws = connected.get(station);
  if (!ws || ws.readyState !== ws.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

/** True while an authenticated agent socket for `station` is open. */
export function isStationConnected(station: string): boolean {
  const ws = connected.get(station);
  return !!ws && ws.readyState === ws.OPEN;
}

/**
 * Closes the station's agent socket with `code`/`reason` (e.g. 4403 'removed' after a delete).
 * The socket is unregistered first, so its close emits no `station_disconnected` and nothing it
 * still sends is stored. Returns false when the station has no socket.
 */
export function closeStation(station: string, code: number, reason: string): boolean {
  const ws = connected.get(station);
  if (!ws) return false;
  connected.delete(station);
  removed.add(ws);
  ws.close(code, reason);
  return true;
}

export interface IngestMetrics { /** messages whose ts looked like Unix seconds and was converted */ secondsTs: number }

export function attachIngest(
  server: http.Server, db: Database, bus: Bus,
  opts: { helloTimeoutMs?: number; log?: (msg: string) => void; metrics?: IngestMetrics } = {},
): WebSocketServer {
  const helloTimeoutMs = opts.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  const log = opts.log ?? ((m: string) => console.warn(m));
  const metrics = opts.metrics ?? { secondsTs: 0 };
  const warnedSeconds = new Set<number>();
  const secondsTs = (stationId: number, station: string) => () => {
    metrics.secondsTs++;
    if (warnedSeconds.has(stationId)) return;
    warnedSeconds.add(stationId);
    log(`ingest: station ${station} sends ts in seconds, expected epoch milliseconds (converted; fix the agent)`);
  };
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
  const setToken = db.prepare('UPDATE stations SET token_hash = ? WHERE id = ?');
  const insSample = db.prepare(
    `INSERT OR REPLACE INTO samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s)
     VALUES (?,?,?,?,?,?,?,?,?)`);
  const openIp = db.prepare('SELECT rowid AS id, ip FROM ip_history WHERE station_id = ? AND to_ts IS NULL ORDER BY from_ts DESC LIMIT 1');
  const closeIp = db.prepare('UPDATE ip_history SET to_ts = ? WHERE rowid = ?');
  const insIp = db.prepare('INSERT INTO ip_history(station_id, ip, from_ts) VALUES (?,?,?)');
  const insEvent = db.prepare('INSERT INTO events(station_id, ts, kind, detail) VALUES (?,?,?,?)');

  /**
   * Enroll flow (spec §6.1, per-STB token): a known station authenticates only with its own
   * token. The shared enroll token is accepted only for an unknown station, or for one whose
   * re-enroll was allowed from the UI (token_hash cleared); the server then issues a fresh
   * random per-station token, stores only its hash and returns it (`enrolled`).
   * Legacy rows whose hash is the enroll token hash (enrolled before per-station tokens) are
   * migrated the same way on their next hello.
   * An enrollment is only a PLAN here: `commit` writes the new hash and must be called only once
   * the `enrolled` frame was delivered to the socket (otherwise a lost frame would lock the
   * station out). `commit` re-checks the row (a concurrent enrollment may have won) and returns
   * the station id, or null when the row changed meanwhile.
   */
  type Auth = { id: number } | { issued: string; commit: () => number | null };
  function authenticate(h: Hello): Auth | null {
    const hash = sha256(h.token);
    const row = getStation.get(h.station) as { id: number; token_hash: string } | undefined;
    const enroll = enrollHash();
    const isEnroll = !!enroll && safeEqualHex(enroll, hash);
    if (row && row.token_hash !== REENROLL && safeEqualHex(row.token_hash, hash) && !isEnroll) {
      setStationUuid(db, row.id, h.earnapp_uuid, Date.now());
      return { id: row.id };
    }
    if (!isEnroll) return null;
    if (row && row.token_hash !== REENROLL && !safeEqualHex(row.token_hash, enroll)) return null; // enrolled: own token only
    const issued = randomBytes(32).toString('base64url');
    const seen = row?.token_hash;
    const commit = db.transaction((): number | null => {
      const now = getStation.get(h.station) as { id: number; token_hash: string } | undefined;
      if (now?.token_hash !== seen) return null;
      if (now) {
        setToken.run(sha256(issued), now.id);
        setStationUuid(db, now.id, h.earnapp_uuid, Date.now());
        return now.id;
      }
      // Insert unmapped; setStationUuid maps it (guarded against another station's uuid) + opens history.
      const id = Number(insStation.run(h.station, null, sha256(issued)).lastInsertRowid);
      setStationUuid(db, id, h.earnapp_uuid, Date.now());
      return id;
    });
    return { issued, commit: () => commit() };
  }

  function onConnection(ws: WebSocket): void {
    let stationId: number | null = null;
    let stationName: string | null = null;
    /** Non-null while an enrollment waits for its enrolled frame to be sent: messages queue here. */
    let enrolling: RawData[] | null = null;
    const register = (id: number, station: string) => {
      stationId = id;
      stationName = station;
      const old = connected.get(station);
      connected.set(station, ws);
      if (old && old !== ws) old.close(4000, 'replaced');
      bus.emit('station_connected', id);
    };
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
      if (removed.has(ws)) return; // station deleted: nothing more from this socket
      if (enrolling) { enrolling.push(data); return; } // replayed once the enrollment is committed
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
        if (!STATION_RE.test(msg.station)) return ws.close(4400, 'invalid station name');
        const auth = authenticate(msg);
        if (auth === null) return reject();
        const station = msg.station;
        if ('id' in auth) return register(auth.id, station);
        // Commit the new token hash only after the frame was handed to the open socket.
        const queued: RawData[] = [];
        enrolling = queued;
        ws.send(JSON.stringify({ t: 'enrolled', token: auth.issued } satisfies Enrolled), (err) => {
          try {
            const id = !err && ws.readyState === ws.OPEN ? auth.commit() : null;
            if (id === null) {
              log(`ingest: enrollment of ${station} not committed (${err ? 'enrolled frame not delivered' : 'socket closed or station changed'})`);
              ws.terminate();
              return;
            }
            enrolling = null;
            register(id, station);
            for (const d of queued) handle(d);
          } catch {
            ws.terminate();
          }
        });
        return;
      }
      switch (msg.t) {
        case 'hello':
          if (msg.station) {
            const row = getStation.get(msg.station) as { id: number } | undefined;
            if (row?.id === stationId) setStationUuid(db, stationId, msg.earnapp_uuid, now);
          }
          break;
        case 'sample': {
          const sts = resolveTs(msg.ts, now, secondsTs(stationId, stationName!));
          insSample.run(stationId, sts, msg.cpu_pct, msg.temp_c, msg.uptime_s, msg.local_ip, msg.public_ip,
            msg.earnapp_active ? 1 : 0, msg.earnapp_since_s);
          if (msg.public_ip) {
            const cur = openIp.get(stationId) as { id: number; ip: string } | undefined;
            if (!cur || cur.ip !== msg.public_ip) {
              if (cur) closeIp.run(sts, cur.id);
              insIp.run(stationId, msg.public_ip, sts);
            }
          }
          const link = msg.link === undefined ? null : parseLink(msg.link); // malformed link: dropped, sample kept
          if (link) {
            const change = recordLink(db, stationId, sts, link);
            if (change) bus.emit('link_mode', stationId, change.from, change.to, change.ssid, stationName!);
          }
          bus.emit('sample', stationId, msg);
          break;
        }
        case 'event':
          insEvent.run(stationId, resolveTs(msg.ts, now, secondsTs(stationId, stationName!)), msg.kind, msg.detail);
          bus.emit('agent_event', stationId, msg);
          break;
        case 'uuid': setStationUuid(db, stationId, msg.earnapp_uuid, now); break; // authenticated stations only (stationId set)
        case 'cmd_result': bus.emit('cmd_result', stationId, msg); break;
        // Consumers (TerminalBridge) only act on frames of their own session AND station.
        case 'pty_data': bus.emit('pty_data', stationId, msg); break;
        case 'pty_close': bus.emit('pty_close', stationId, msg); break;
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
