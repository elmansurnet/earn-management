import type http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Database } from 'better-sqlite3';
import { parseAgentMessage, type Hello } from '../protocol.js';
import type { Bus } from '../bus.js';

const CLAMP_MS = 5 * 60_000;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
const clampTs = (ts: number, now: number) => Math.min(Math.max(ts, now - CLAMP_MS), now + CLAMP_MS);

export function attachIngest(server: http.Server, db: Database, bus: Bus): void {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/agent') return; // other handlers may take it
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws));
  });

  const getStation = db.prepare('SELECT id, token_hash FROM stations WHERE name = ?');
  const getEnroll = db.prepare("SELECT value FROM settings WHERE key = 'enroll_token'");
  const insStation = db.prepare('INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES (?,?,?)');
  const updUuid = db.prepare('UPDATE stations SET earnapp_uuid = ? WHERE id = ?');
  const insSample = db.prepare(
    `INSERT OR REPLACE INTO samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s)
     VALUES (?,?,?,?,?,?,?,?,?)`);
  const insEvent = db.prepare('INSERT INTO events(station_id, ts, kind, detail) VALUES (?,?,?,?)');

  function authenticate(h: Hello): number | null {
    const hash = sha256(h.token);
    const row = getStation.get(h.station) as { id: number; token_hash: string } | undefined;
    if (row) {
      if (!safeEqualHex(row.token_hash, hash)) return null;
      updUuid.run(h.earnapp_uuid, row.id);
      return row.id;
    }
    const enroll = (getEnroll.get() as { value: string } | undefined)?.value;
    if (!enroll || !safeEqualHex(sha256(enroll), hash)) return null;
    return Number(insStation.run(h.station, h.earnapp_uuid, hash).lastInsertRowid);
  }

  function onConnection(ws: WebSocket): void {
    let stationId: number | null = null;
    const reject = () => ws.close(4401, 'unauthorized');

    ws.on('message', (data) => {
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
        case 'sample':
          insSample.run(stationId, now, msg.cpu_pct, msg.temp_c, msg.uptime_s, msg.local_ip, msg.public_ip,
            msg.earnapp_active ? 1 : 0, msg.earnapp_since_s);
          bus.emit('sample', stationId, msg);
          break;
        case 'event':
          insEvent.run(stationId, clampTs(msg.ts, now), msg.kind, msg.detail);
          bus.emit('agent_event', stationId, msg);
          break;
        case 'cmd_result': bus.emit('cmd_result', stationId, msg); break;
        case 'pty_data': bus.emit('pty_data', stationId, msg); break;
        default: break;
      }
    });
    ws.on('close', () => { if (stationId !== null) bus.emit('station_disconnected', stationId); });
    ws.on('error', () => ws.terminate());
  }
}
