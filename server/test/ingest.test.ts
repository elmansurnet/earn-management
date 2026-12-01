import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const nextMsg = (ws: WebSocket) => new Promise<Record<string, unknown>>((r) => ws.once('message', (d) => r(JSON.parse(d.toString()))));
/** Enrolls `station` with the enroll token and returns its per-station token (socket stays open). */
async function enroll(uuid: string | null, station = 'stb-01'): Promise<string> {
  const ws = await connect();
  const m = nextMsg(ws);
  ws.send(hello('good', uuid, station));
  return String((await m).token);
}
const closed = (ws: WebSocket) => new Promise<number>((r) => ws.on('close', (c) => r(c)));

describe('ingest', () => {
  it('creates station on hello with enroll token, stores uuid and replies with a per-station token', async () => {
    const ws = await connect();
    const m = nextMsg(ws);
    ws.send(hello('good', 'uuid-1'));
    const enrolled = await m;
    expect(enrolled.t).toBe('enrolled');
    expect(String(enrolled.token)).toMatch(/^[A-Za-z0-9_-]{43,}$/); // >= 32 random bytes, base64url
    const row = db.prepare('SELECT * FROM stations WHERE name=?').get('stb-01') as any;
    expect(row.earnapp_uuid).toBe('uuid-1');
    expect(row.token_hash).toBe(sha(String(enrolled.token))); // only the hash is stored
    expect(row.token_hash).not.toBe(sha('good'));
  });

  it('wrong token closes with 4401 and writes nothing', async () => {
    const ws = await connect();
    const c = closed(ws);
    ws.send(hello('bad', 'uuid-1'));
    expect(await c).toBe(4401);
    expect((db.prepare('SELECT COUNT(*) n FROM stations').get() as any).n).toBe(0);
  });

  it('second hello (own token) with new uuid updates the same row', async () => {
    const token = await enroll('uuid-1');
    const b = await connect();
    b.send(hello(token, 'uuid-2'));
    await wait(100);
    const rows = db.prepare('SELECT * FROM stations').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].earnapp_uuid).toBe('uuid-2');
  });

  it('existing station may reconnect with its own token (enroll token removed)', async () => {
    const token = await enroll('u');
    db.prepare("DELETE FROM settings WHERE key='enroll_token'").run();
    const b = await connect();
    b.send(hello(token, 'u'));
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

  const smp = (ts: number, extra: object = {}) => JSON.stringify({ t: 'sample', ts, cpu_pct: 5, temp_c: 40, uptime_s: 10, local_ip: '10.0.0.2', public_ip: '1.2.3.4', earnapp_active: true, earnapp_since_s: 7, ...extra });
  const evt = (ts: number) => JSON.stringify({ t: 'event', ts, kind: 'dns_fail', detail: 'x' });

  it('stores sample and event with agent ts when in range (backfill)', async () => {
    const ws = await connect();
    ws.send(hello('good', 'u'));
    await wait(100);
    const t0 = Date.now();
    ws.send(smp(t0 - 3_600_000));
    ws.send(evt(t0 - 3_600_000));
    await wait(150);
    const s = db.prepare('SELECT * FROM samples').all() as any[];
    expect(s).toHaveLength(1);
    expect(s[0].earnapp_active).toBe(1);
    expect(s[0].ts).toBe(t0 - 3_600_000);
    const e = db.prepare('SELECT * FROM events').all() as any[];
    expect(e).toHaveLength(1);
    expect(e[0].kind).toBe('dns_fail');
    expect(e[0].ts).toBe(t0 - 3_600_000);
  });

  it('records ip_history on public_ip change; null public_ip neither closes nor opens', async () => {
    const ws = await connect();
    ws.send(hello('good', 'u'));
    await wait(100);
    const t0 = Date.now() - 600_000;
    ws.send(smp(t0, { public_ip: '1.1.1.1' }));
    ws.send(smp(t0 + 1000, { public_ip: '1.1.1.1' }));
    ws.send(smp(t0 + 2000, { public_ip: null }));
    ws.send(smp(t0 + 3000, { public_ip: '1.1.1.1' }));
    ws.send(smp(t0 + 4000, { public_ip: '2.2.2.2' }));
    await wait(200);
    const rows = db.prepare('SELECT ip, from_ts, to_ts FROM ip_history ORDER BY from_ts').all() as any[];
    expect(rows).toEqual([
      { ip: '1.1.1.1', from_ts: t0, to_ts: t0 + 4000 },
      { ip: '2.2.2.2', from_ts: t0 + 4000, to_ts: null },
    ]);
  });

  it('falls back to receive time for ts older than 7 days or >5 min in future', async () => {
    const ws = await connect();
    ws.send(hello('good', 'u'));
    await wait(100);
    const t0 = Date.now();
    ws.send(smp(t0 - 8 * 24 * 3600_000));
    await wait(20); // distinct receive times, else fallback rows share a PK
    ws.send(smp(t0 + 6 * 60_000, { cpu_pct: 9 }));
    ws.send(evt(t0 - 8 * 24 * 3600_000));
    ws.send(evt(t0 + 6 * 60_000));
    await wait(200);
    const t1 = Date.now();
    const rows = [...(db.prepare('SELECT ts FROM samples').all() as any[]), ...(db.prepare('SELECT ts FROM events').all() as any[])];
    expect(rows).toHaveLength(4);
    for (const r of rows) {
      expect(r.ts).toBeGreaterThanOrEqual(t0);
      expect(r.ts).toBeLessThanOrEqual(t1);
    }
  });

  it('a burst of buffered samples keeps one row per own ts', async () => {
    const ws = await connect();
    ws.send(hello('good', 'u'));
    await wait(100);
    const t0 = Date.now();
    const tss = [1, 2, 3, 4, 5].map((i) => t0 - i * 60_000);
    tss.forEach((t) => ws.send(smp(t)));
    await wait(200);
    const got = (db.prepare('SELECT ts FROM samples ORDER BY ts').all() as any[]).map((r) => r.ts);
    expect(got).toEqual([...tss].sort((a, b) => a - b));
  });

  it('a DB failure in the message handler terminates the socket without crashing', async () => {
    const ws = await connect();
    ws.send(hello('good', 'u'));
    await wait(100);
    db.exec('DROP TABLE samples');
    const c = closed(ws);
    ws.send(smp(Date.now()));
    await c;
    const ws2 = await connect();
    expect(ws2.readyState).toBe(WebSocket.OPEN);
  });

  it('messages before hello are ignored/closed without rows', async () => {
    const ws = await connect();
    const c = closed(ws);
    ws.send(JSON.stringify({ t: 'event', ts: Date.now(), kind: 'dns_fail', detail: 'x' }));
    expect(await c).toBe(4401);
    expect((db.prepare('SELECT COUNT(*) n FROM events').get() as any).n).toBe(0);
  });

  it('closes an unauthenticated socket after the hello timeout', async () => {
    const srv = http.createServer();
    attachIngest(srv, db, new Bus(), { helloTimeoutMs: 100 });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const ws = new WebSocket(`ws://127.0.0.1:${(srv.address() as AddressInfo).port}/agent`);
    sockets.push(ws);
    const code = await new Promise<number>((r) => ws.on('close', (c) => r(c)));
    expect(code).toBe(4401);
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  });
});

describe('final review I1: per-station token', () => {
  it('the enroll token does not authenticate an already-enrolled station (4401), its own token does', async () => {
    const token = await enroll('u-1');
    const spoof = await connect();
    const c = closed(spoof);
    spoof.send(hello('good', 'u-evil'));
    expect(await c).toBe(4401);
    expect((db.prepare('SELECT earnapp_uuid u FROM stations').get() as any).u).toBe('u-1');
    const ok = await connect();
    ok.send(hello(token, 'u-1'));
    await wait(100);
    expect(ok.readyState).toBe(WebSocket.OPEN);
  });

  it("another station's token does not authenticate (4401)", async () => {
    const t1 = await enroll('u-1', 'stb-01');
    await enroll('u-2', 'stb-02');
    const ws = await connect();
    const c = closed(ws);
    ws.send(hello(t1, 'u-2', 'stb-02'));
    expect(await c).toBe(4401);
  });

  it('after re-enroll is allowed (token_hash cleared) the enroll token re-enrolls once and issues a new token', async () => {
    const old = await enroll('u-1');
    db.prepare("UPDATE stations SET token_hash='' WHERE name='stb-01'").run();
    const ws = await connect();
    const m = nextMsg(ws);
    ws.send(hello('good', 'u-1'));
    const fresh = String((await m).token);
    expect(fresh).not.toBe(old);
    expect((db.prepare('SELECT token_hash h FROM stations').get() as any).h).toBe(sha(fresh));
    expect((db.prepare('SELECT COUNT(*) n FROM stations').get() as any).n).toBe(1);
    const again = await connect();
    const c = closed(again);
    again.send(hello('good', 'u-1')); // the window is closed again
    expect(await c).toBe(4401);
  });

  it('a legacy station whose token_hash is the enroll token hash is migrated to its own token', async () => {
    db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES ('stb-01','u',?)").run(sha('good'));
    const ws = await connect();
    const m = nextMsg(ws);
    ws.send(hello('good', 'u'));
    const t = String((await m).token);
    expect((db.prepare('SELECT token_hash h FROM stations').get() as any).h).toBe(sha(t));
  });

  it('cmd_result is emitted with the reporting station id', async () => {
    const tA = await enroll('u-1', 'stb-01');
    const got: number[] = [];
    bus.on('cmd_result', (id) => got.push(id));
    const a = await connect();
    a.send(hello(tA, 'u-1', 'stb-01'));
    await wait(50);
    a.send(JSON.stringify({ t: 'cmd_result', id: 'x', exit_code: 0, stdout: '', stderr: '', timed_out: false }));
    await wait(100);
    const id = (db.prepare("SELECT id FROM stations WHERE name='stb-01'").get() as any).id;
    expect(got).toEqual([id]);
  });
});

describe('final review I4 + station name validation', () => {
  it('a hello with earnapp_uuid null keeps the stored mapping; a different uuid updates it', async () => {
    const token = await enroll('uuid-1');
    const b = await connect();
    b.send(hello(token, null));
    await wait(100);
    expect((db.prepare('SELECT earnapp_uuid u FROM stations').get() as any).u).toBe('uuid-1');
    b.send(hello(token, null)); // in-session hello too
    await wait(100);
    expect((db.prepare('SELECT earnapp_uuid u FROM stations').get() as any).u).toBe('uuid-1');
    const c = await connect();
    c.send(hello(token, 'uuid-2'));
    await wait(100);
    expect((db.prepare('SELECT earnapp_uuid u FROM stations').get() as any).u).toBe('uuid-2');
  });

  it('a station name outside ^[A-Za-z0-9._-]{1,64}$ is rejected with 4400 and nothing is written', async () => {
    for (const bad of ['', 'stb 01', 'stb/01', 'a'.repeat(65), 'stb-01\n']) {
      const ws = await connect();
      const c = closed(ws);
      ws.send(hello('good', 'u', bad));
      expect(await c).toBe(4400);
    }
    expect((db.prepare('SELECT COUNT(*) n FROM stations').get() as any).n).toBe(0);
  });
});

describe('enroll token at rest', () => {
  const h = (s: string) => createHash('sha256').update(s).digest('hex');
  it('accepts a hashed enroll token (sha256:<hex>) and rejects a wrong one', async () => {
    db.prepare("UPDATE settings SET value=? WHERE key='enroll_token'").run(`sha256:${h('hashed-secret')}`);
    const bad = await connect();
    const c = closed(bad);
    bad.send(hello('sha256:' + h('hashed-secret'), 'u', 'stb-x')); // the stored hash itself is not a valid token
    expect(await c).toBe(4401);
    const ws = await connect();
    const m = nextMsg(ws);
    ws.send(hello('hashed-secret', 'uuid-9', 'stb-09'));
    expect((await m).t).toBe('enrolled');
    expect(db.prepare('SELECT name FROM stations').all()).toEqual([{ name: 'stb-09' }]);
  });
  it('a legacy plaintext enroll token is hashed in place on first read', async () => {
    const ws = await connect();
    ws.send(hello('nope', null, 'stb-z'));
    await wait(100);
    expect(db.prepare("SELECT value FROM settings WHERE key='enroll_token'").get()).toEqual({ value: `sha256:${h('good')}` });
    const ok = await connect();
    ok.send(hello('good', 'uuid-1'));
    await wait(100);
    expect(db.prepare('SELECT COUNT(*) n FROM stations').get()).toEqual({ n: 1 });
  });
});

describe('final review I7: ts in seconds', () => {
  it('a plausible Unix-seconds ts is converted to ms (warned once per station, counted); implausible falls back', async () => {
    const smp = (ts: number) => JSON.stringify({ t: 'sample', ts, cpu_pct: 5, temp_c: 40, uptime_s: 10, local_ip: '10.0.0.2', public_ip: '1.2.3.4', earnapp_active: true, earnapp_since_s: 7 });
    const evt = (ts: number) => JSON.stringify({ t: 'event', ts, kind: 'dns_fail', detail: 'x' });
    const logs: string[] = [];
    const srv = http.createServer();
    const metrics = { secondsTs: 0 };
    attachIngest(srv, db, new Bus(), { log: (m) => logs.push(m), metrics });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const ws = new WebSocket(`ws://127.0.0.1:${(srv.address() as AddressInfo).port}/agent`);
    sockets.push(ws);
    await new Promise((r) => ws.on('open', r));
    ws.send(hello('good', 'u'));
    await wait(100);
    const sec = Math.floor(Date.now() / 1000) - 3600;
    ws.send(smp(sec));
    ws.send(smp(sec + 15));
    ws.send(evt(sec + 20));
    ws.send(smp(12345)); // neither ms nor plausible seconds: receive time
    await wait(200);
    const ts = (db.prepare('SELECT ts FROM samples ORDER BY ts').all() as any[]).map((r) => r.ts);
    expect(ts.slice(0, 2)).toEqual([sec * 1000, (sec + 15) * 1000]);
    expect(ts[2]).toBeGreaterThan(Date.now() - 5000);
    expect((db.prepare('SELECT ts FROM events').get() as any).ts).toBe((sec + 20) * 1000);
    expect(logs.filter((l) => /seconds/.test(l))).toHaveLength(1);
    expect(metrics.secondsTs).toBe(3);
    ws.terminate();
    await wait(50);
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  });
});

describe('link mode ingest (task 19)', () => {
  const lnk = (o: object = {}) => ({ iface: 'wlan0', ssid: 'PRIMARY', default_iface: 'wlan0', default_metric: 100, tether: false,
    wifiid: { profile: 'p', primary_ssid: 'PRIMARY', backup_ssid: 'BACKUP', stb_id: null, backup_active: false, failover_active: false, reason: null, hold_until: null, paused: false }, ...o });
  const backup = () => lnk({ ssid: 'BACKUP', wifiid: { ...lnk().wifiid, backup_active: true, reason: 'weak', hold_until: 1_700_000_000_000 } });
  const smp = (ts: number, link?: unknown) => JSON.stringify({ t: 'sample', ts, cpu_pct: 5, temp_c: 40, uptime_s: 10, local_ip: '10.0.0.2', public_ip: '1.2.3.4', earnapp_active: true, earnapp_since_s: 7, ...(link === undefined ? {} : { link }) });
  const start = async () => { const ws = await connect(); ws.send(hello('good', 'u')); await wait(100); return ws; };

  it('stores link, link_history rows and one link_mode event per transition; bus emits link_mode', async () => {
    const ws = await start();
    const seen: unknown[][] = [];
    bus.on('link_mode', (...a) => seen.push(a));
    const t0 = Date.now();
    ws.send(smp(t0 - 20_000, lnk()));
    ws.send(smp(t0 - 10_000, backup()));
    ws.send(smp(t0, backup()));
    await wait(200);
    const cur = db.prepare('SELECT * FROM station_link').all() as any[];
    expect(cur).toHaveLength(1);
    expect(cur[0]).toMatchObject({ mode: 'backup_wifi', ssid: 'BACKUP', primary_ssid: 'PRIMARY', backup_ssid: 'BACKUP', reason: 'weak', since_ts: t0 - 10_000, ts: t0 });
    expect(JSON.parse(cur[0].link_json).wifiid.hold_until).toBe(1_700_000_000_000);
    const h = db.prepare('SELECT mode, from_ts, to_ts FROM link_history ORDER BY from_ts').all();
    expect(h).toEqual([{ mode: 'primary', from_ts: t0 - 20_000, to_ts: t0 - 10_000 }, { mode: 'backup_wifi', from_ts: t0 - 10_000, to_ts: null }]);
    const ev = db.prepare("SELECT detail, ts FROM events WHERE kind='link_mode'").all();
    expect(ev).toEqual([{ detail: 'primary→backup_wifi', ts: t0 - 10_000 }]);
    expect(seen).toEqual([[1, null, 'primary', 'PRIMARY', 'stb-01'], [1, 'primary', 'backup_wifi', 'BACKUP', 'stb-01']]);
    ws.send(smp(t0 + 1000, lnk()));
    await wait(150);
    expect(db.prepare("SELECT detail FROM events WHERE kind='link_mode' ORDER BY ts").all()).toEqual([{ detail: 'primary→backup_wifi' }, { detail: 'backup_wifi→primary' }]);
  });

  it('a sample without link (old agent) is stored and does not touch the mode', async () => {
    const ws = await start();
    const t0 = Date.now();
    ws.send(smp(t0 - 5000, backup()));
    ws.send(smp(t0));
    await wait(150);
    expect(db.prepare('SELECT COUNT(*) c FROM samples').get()).toEqual({ c: 2 });
    expect(db.prepare('SELECT mode, ts FROM station_link').all()).toEqual([{ mode: 'backup_wifi', ts: t0 - 5000 }]);
    expect(db.prepare('SELECT COUNT(*) c FROM link_history').get()).toEqual({ c: 1 });
  });

  it('a malformed link is ignored (sample kept, connection stays open, no link rows)', async () => {
    const ws = await start();
    let closed = false;
    ws.on('close', () => { closed = true; });
    const t0 = Date.now();
    ws.send(smp(t0 - 3000, 'garbage'));
    ws.send(smp(t0 - 2000, { iface: 5, tether: 'yes' }));
    ws.send(smp(t0 - 1000, { ...lnk(), wifiid: { backup_active: 'x' } }));
    ws.send(smp(t0, lnk()));
    await wait(200);
    expect(closed).toBe(false);
    expect(db.prepare('SELECT COUNT(*) c FROM samples').get()).toEqual({ c: 4 });
    expect(db.prepare('SELECT mode FROM station_link').all()).toEqual([{ mode: 'primary' }]);
    expect(db.prepare('SELECT COUNT(*) c FROM link_history').get()).toEqual({ c: 1 });
  });

  it('agents cannot forge a link_mode event', async () => {
    const ws = await start();
    ws.send(JSON.stringify({ t: 'event', ts: Date.now(), kind: 'link_mode', detail: 'primary→backup_wifi' }));
    await wait(150);
    expect(db.prepare("SELECT COUNT(*) c FROM events WHERE kind='link_mode'").get()).toEqual({ c: 0 });
  });
});

describe('fix wave S2: agent pty_close', () => {
  it('is emitted on the bus with the reporting station id', async () => {
    const token = await enroll('u-1');
    const got: [number, unknown][] = [];
    bus.on('pty_close', (id, m) => got.push([id, m]));
    const ws = await connect();
    ws.send(hello(token, 'u-1'));
    await wait(50);
    ws.send(JSON.stringify({ t: 'pty_close', sid: 's-1' }));
    await wait(100);
    const id = (db.prepare("SELECT id FROM stations WHERE name='stb-01'").get() as any).id;
    expect(got).toEqual([[id, { t: 'pty_close', sid: 's-1' }]]);
  });
});

describe('fix wave S3: the per-station token hash is committed only after the enrolled frame was sent', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  /** Makes the server's `enrolled` send fail (the client's own sends pass through). */
  function failEnrolledSend() {
    vi.spyOn(console, 'warn').mockImplementation(() => {}); // the expected "not committed" log line
    const orig = WebSocket.prototype.send;
    return vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, data: any, ...rest: any[]) {
      const cb = rest.find((x) => typeof x === 'function') as ((e?: Error) => void) | undefined;
      if (typeof data === 'string' && data.includes('"enrolled"')) { cb?.(new Error('send failed')); return; }
      return (orig as any).call(this, data, ...rest);
    });
  }

  it('a new station: send fails -> no station row, socket closed, station can enroll later', async () => {
    const spy = failEnrolledSend();
    const ws = await connect();
    const c = closed(ws);
    ws.send(hello('good', 'u-1'));
    await c;
    spy.mockRestore();
    expect((db.prepare('SELECT COUNT(*) n FROM stations').get() as any).n).toBe(0);
    const token = await enroll('u-1');
    expect((db.prepare('SELECT token_hash h FROM stations').get() as any).h).toBe(sha(token));
  });

  it('a re-enroll: send fails -> token_hash stays cleared (still enrollable)', async () => {
    await enroll('u-1');
    db.prepare("UPDATE stations SET token_hash='' WHERE name='stb-01'").run();
    const spy = failEnrolledSend();
    const ws = await connect();
    const c = closed(ws);
    ws.send(hello('good', 'u-1'));
    await c;
    spy.mockRestore();
    expect((db.prepare('SELECT token_hash h FROM stations').get() as any).h).toBe('');
    const token = await enroll('u-1');
    expect((db.prepare('SELECT token_hash h FROM stations').get() as any).h).toBe(sha(token));
  });

  it('messages sent right after hello are processed once the enrollment is committed', async () => {
    const ws = await connect();
    const m = nextMsg(ws);
    ws.send(hello('good', 'u-1'));
    ws.send(JSON.stringify({ t: 'event', ts: Date.now(), kind: 'earnapp_stop', detail: '' }));
    await m;
    await wait(100);
    expect((db.prepare('SELECT COUNT(*) n FROM events').get() as any).n).toBe(1);
  });
});

describe('uuid updates', () => {
  const hist = () => db.prepare('SELECT uuid, to_ts t FROM station_uuid_history ORDER BY from_ts, rowid').all() as { uuid: string; t: number | null }[];
  const cur = () => (db.prepare('SELECT earnapp_uuid u FROM stations').get() as { u: string }).u;
  /** Enrolls and returns the still-open authenticated socket plus the issued token. */
  async function enrolled(uuid: string | null): Promise<{ ws: WebSocket; token: string }> {
    const ws = await connect();
    const m = nextMsg(ws);
    ws.send(hello('good', uuid));
    return { ws, token: String((await m).token) };
  }

  it('a uuid frame from an authenticated station updates mapping + history; same uuid adds nothing', async () => {
    const { ws } = await enrolled('sdk-node-aaa');
    expect(hist()).toEqual([{ uuid: 'sdk-node-aaa', t: null }]);
    ws.send(JSON.stringify({ t: 'uuid', earnapp_uuid: 'sdk-node-bbb' }));
    await wait(100);
    expect(cur()).toBe('sdk-node-bbb');
    expect(hist().map((r) => r.uuid)).toEqual(['sdk-node-aaa', 'sdk-node-bbb']);
    expect(hist()[0]!.t).not.toBeNull();
    expect(db.prepare("SELECT 1 FROM audit WHERE action='station_uuid_changed'").all()).toHaveLength(1);
    expect(db.prepare("SELECT 1 FROM events WHERE kind='uuid_changed'").all()).toHaveLength(1);
    ws.send(JSON.stringify({ t: 'uuid', earnapp_uuid: 'sdk-node-bbb' }));
    await wait(100);
    expect(hist()).toHaveLength(2);
  });

  it('a malformed uuid frame is ignored: socket stays open, mapping intact', async () => {
    const { ws } = await enrolled('sdk-node-aaa');
    ws.send(JSON.stringify({ t: 'uuid', earnapp_uuid: 'not-a-uuid; DROP' }));
    ws.send(JSON.stringify({ t: 'uuid', earnapp_uuid: null }));
    await wait(100);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(cur()).toBe('sdk-node-aaa');
    expect(hist()).toHaveLength(1);
  });

  it("a uuid frame carrying another station's uuid leaves both mappings intact and the socket open", async () => {
    await enrolled('sdk-node-aaa'); // stb-01
    const ws = await connect();
    const m = nextMsg(ws);
    ws.send(hello('good', 'sdk-node-bbb', 'stb-02'));
    await m;
    ws.send(JSON.stringify({ t: 'uuid', earnapp_uuid: 'sdk-node-aaa' }));
    await wait(150);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    const rows = db.prepare('SELECT name, earnapp_uuid u FROM stations ORDER BY name').all();
    expect(rows).toEqual([{ name: 'stb-01', u: 'sdk-node-aaa' }, { name: 'stb-02', u: 'sdk-node-bbb' }]);
    expect(db.prepare("SELECT 1 FROM audit WHERE action='station_uuid_conflict'").all()).toHaveLength(1);
  });

  it("a new station enrolling with another station's uuid enrolls but stays unmapped (conflict audited); a free uuid maps with history", async () => {
    await enrolled('sdk-node-aaa'); // stb-01 owns it
    const ws = await connect();
    const m = nextMsg(ws);
    ws.send(hello('good', 'sdk-node-aaa', 'stb-clone'));
    expect((await m).t).toBe('enrolled');
    const rows = db.prepare('SELECT name, earnapp_uuid u FROM stations ORDER BY name').all();
    expect(rows).toEqual([{ name: 'stb-01', u: 'sdk-node-aaa' }, { name: 'stb-clone', u: null }]);
    expect(db.prepare("SELECT 1 FROM audit WHERE action='station_uuid_conflict'").all()).toHaveLength(1);
    expect(db.prepare("SELECT 1 FROM station_uuid_history WHERE station_id=2").all()).toHaveLength(0);
    const ws2 = await connect();
    const m2 = nextMsg(ws2);
    ws2.send(hello('good', 'sdk-node-free', 'stb-new'));
    expect((await m2).t).toBe('enrolled');
    expect((db.prepare("SELECT earnapp_uuid u FROM stations WHERE name='stb-new'").get() as { u: string }).u).toBe('sdk-node-free');
    expect(db.prepare("SELECT 1 FROM station_uuid_history h JOIN stations s ON s.id=h.station_id WHERE s.name='stb-new' AND h.uuid='sdk-node-free'").all()).toHaveLength(1);
  });

  it('hello with a new uuid records history; hello with null keeps the mapping', async () => {
    const { token } = await enrolled('sdk-node-aaa');
    const ws2 = await connect();
    ws2.send(hello(token, 'sdk-node-ccc'));
    await wait(150);
    expect(cur()).toBe('sdk-node-ccc');
    expect(hist().map((r) => r.uuid)).toEqual(['sdk-node-aaa', 'sdk-node-ccc']);
    const ws3 = await connect();
    ws3.send(hello(token, null));
    await wait(150);
    expect(cur()).toBe('sdk-node-ccc');
    expect(hist()).toHaveLength(2);
  });
});
