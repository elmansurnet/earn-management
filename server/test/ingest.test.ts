import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db/index.js';
import { attachIngest } from '../src/ingest/ws.js';
import { Bus } from '../src/bus.js';

let server: http.Server;
let db: ReturnType<typeof openDb>;
let bus: Bus;
let url: string;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  db = openDb(':memory:');
  db.prepare("INSERT INTO settings(key,value) VALUES('enroll_token','good')").run();
  bus = new Bus();
  server = http.createServer();
  attachIngest(server, db, bus);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/agent`;
});
afterEach(async () => {
  sockets.forEach((s) => s.terminate());
  sockets.length = 0;
  await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  db.close();
});

function connect(): Promise<WebSocket> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url);
    sockets.push(ws);
    ws.on('open', () => res(ws));
    ws.on('error', rej);
  });
}
const hello = (token: string, uuid: string | null, station = 'stb-01') =>
  JSON.stringify({ t: 'hello', station, token, earnapp_uuid: uuid, agent_version: '1' });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const closed = (ws: WebSocket) => new Promise<number>((r) => ws.on('close', (c) => r(c)));

describe('ingest', () => {
  it('creates station on hello with enroll token and stores uuid', async () => {
    const ws = await connect();
    ws.send(hello('good', 'uuid-1'));
    await wait(100);
    const row = db.prepare('SELECT * FROM stations WHERE name=?').get('stb-01') as any;
    expect(row.earnapp_uuid).toBe('uuid-1');
    expect(row.token_hash).toBe(createHash('sha256').update('good').digest('hex'));
  });

  it('wrong token closes with 4401 and writes nothing', async () => {
    const ws = await connect();
    const c = closed(ws);
    ws.send(hello('bad', 'uuid-1'));
    expect(await c).toBe(4401);
    expect((db.prepare('SELECT COUNT(*) n FROM stations').get() as any).n).toBe(0);
  });

  it('second hello with new uuid updates the same row', async () => {
    const a = await connect();
    a.send(hello('good', 'uuid-1'));
    await wait(100);
    const b = await connect();
    b.send(hello('good', 'uuid-2'));
    await wait(100);
    const rows = db.prepare('SELECT * FROM stations').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].earnapp_uuid).toBe('uuid-2');
  });

  it('existing station may reconnect with its own token', async () => {
    const a = await connect();
    a.send(hello('good', 'u'));
    await wait(100);
    db.prepare("DELETE FROM settings WHERE key='enroll_token'").run();
    const b = await connect();
    b.send(hello('good', 'u'));
    await wait(100);
    expect(b.readyState).toBe(WebSocket.OPEN);
  });

  it('no enroll token configured: new station rejected', async () => {
    db.prepare("DELETE FROM settings WHERE key='enroll_token'").run();
    const ws = await connect();
    const c = closed(ws);
    ws.send(hello('good', 'u'));
    expect(await c).toBe(4401);
  });

  it('stores sample and event, clamping ts', async () => {
    const ws = await connect();
    ws.send(hello('good', 'u'));
    await wait(100);
    const t0 = Date.now();
    ws.send(JSON.stringify({ t: 'sample', ts: t0 - 3_600_000, cpu_pct: 5, temp_c: 40, uptime_s: 10, local_ip: '10.0.0.2', public_ip: '1.2.3.4', earnapp_active: true, earnapp_since_s: 7 }));
    ws.send(JSON.stringify({ t: 'event', ts: t0, kind: 'dns_fail', detail: 'x' }));
    await wait(150);
    const s = db.prepare('SELECT * FROM samples').all() as any[];
    expect(s).toHaveLength(1);
    expect(s[0].earnapp_active).toBe(1);
    expect(s[0].ts).toBeGreaterThanOrEqual(t0 - 5 * 60000 - 1000);
    const e = db.prepare('SELECT * FROM events').all() as any[];
    expect(e).toHaveLength(1);
    expect(e[0].kind).toBe('dns_fail');
  });

  it('messages before hello are ignored/closed without rows', async () => {
    const ws = await connect();
    const c = closed(ws);
    ws.send(JSON.stringify({ t: 'event', ts: Date.now(), kind: 'dns_fail', detail: 'x' }));
    expect(await c).toBe(4401);
    expect((db.prepare('SELECT COUNT(*) n FROM events').get() as any).n).toBe(0);
  });
});
