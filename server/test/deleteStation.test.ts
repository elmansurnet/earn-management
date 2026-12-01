import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { authenticator } from 'otplib';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { openDb } from '../src/db/index.js';
import { Bus } from '../src/bus.js';
import { buildApp, STATION_CHILD_TABLES, type AppDeps } from '../src/api/routes.js';
import { SettingsService } from '../src/api/settings.js';
import { LiveHub } from '../src/api/live.js';
import { SessionStore } from '../src/auth/session.js';
import { LoginLimiter } from '../src/auth/limiter.js';
import { hashPassword } from '../src/auth/password.js';
import { attachIngest, closeStation, sendToStation } from '../src/ingest/ws.js';
import { createSender } from '../src/commands/sender.js';
import { FakeAgent, waitFor } from './helpers/fakeAgent.js';

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const APP_SECRET = 'test-app-secret-0123456789abcdef';
const ENROLL = 'enroll-token-for-delete-tests';
let HASH = '';
beforeAll(async () => { HASH = await hashPassword('pw'); });

type Db = ReturnType<typeof openDb>;
let current: { app: FastifyInstance; db: Db; agents: FakeAgent[] } | null = null;
afterEach(async () => {
  if (!current) return;
  for (const a of current.agents) await a.close().catch(() => {});
  await current.app.close();
  current.db.close();
  current = null;
});

async function setup(extra: Partial<AppDeps> = {}) {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO settings(key,value) VALUES('enroll_token',?)").run(ENROLL);
  const bus = new Bus();
  const idOf = db.prepare('SELECT id FROM stations WHERE name=?');
  const deps: AppDeps = {
    db, bus, settings: new SettingsService(db, APP_SECRET), sessions: new SessionStore(),
    limiter: new LoginLimiter(5, 900_000), auth: { passwordHash: HASH, totpSecret: SECRET },
    send: createSender(bus, sendToStation, (n) => (idOf.get(n) as { id: number } | undefined)?.id, { graceMs: 0 }),
    stationSend: sendToStation, repair: { manualRepair: vi.fn(async () => {}) }, live: new LiveHub(),
    state: { unmapped: 0, repair: new Map() }, uninstallWaitMs: 400, ...extra,
  };
  const app = buildApp(deps);
  attachIngest(app.server, db, bus, { log: () => {} });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  current = { app, db, agents: [] };
  const agent = async (name: string, uuid: string | null) => {
    const a = new FakeAgent(port, name, ENROLL, uuid);
    await a.connect();
    await waitFor(() => !!db.prepare('SELECT 1 FROM stations WHERE name=?').get(name), 3000, 'enrolled');
    current!.agents.push(a);
    return a;
  };
  return { app, db, deps, port, agent };
}

async function login(app: FastifyInstance) {
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw', totp: authenticator.generate(SECRET) } });
  const c = r.cookies.find((x) => x.name === 'sid')!;
  return { cookie: `sid=${c.value}`, csrf: (r.json() as { csrf: string }).csrf };
}

const idOf = (db: Db, name: string) => (db.prepare('SELECT id FROM stations WHERE name=?').get(name) as { id: number } | undefined)?.id;
const audits = (db: Db, action: string) =>
  (db.prepare('SELECT detail_json d FROM audit WHERE action=? ORDER BY id').all(action) as { d: string }[]).map((r) => JSON.parse(r.d) as Record<string, unknown>);

/** Every table with a foreign key to stations(id), discovered from the live schema. */
function childTables(db: Db): string[] {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
  return tables.filter((t) => (db.prepare(`PRAGMA foreign_key_list(${t})`).all() as { table: string }[]).some((f) => f.table === 'stations')).sort();
}

/** One row in every dependent table (and earn_* by uuid) for station `id`. */
function populate(db: Db, id: number, uuid: string): void {
  const t = 1_700_000_000_000;
  db.prepare('INSERT INTO samples(station_id, ts, cpu_pct) VALUES (?,?,1)').run(id, t);
  db.prepare('INSERT INTO sample_rollups(station_id, hour_ts, n) VALUES (?,?,1)').run(id, t);
  db.prepare("INSERT INTO events(station_id, ts, kind, detail) VALUES (?,?,'agent_start','')").run(id, t);
  db.prepare('INSERT INTO outages(station_id, from_ts) VALUES (?,?)').run(id, t);
  db.prepare("INSERT INTO ip_history(station_id, ip, from_ts) VALUES (?,'1.2.3.4',?)").run(id, t);
  db.prepare("INSERT INTO station_link(station_id, ts, mode, since_ts) VALUES (?,?,'primary',?)").run(id, t, t);
  db.prepare("INSERT INTO link_history(station_id, from_ts, mode) VALUES (?,?,'primary')").run(id, t);
  db.prepare('INSERT INTO station_uuid_history(station_id, uuid, from_ts) VALUES (?,?,?)').run(id, `${uuid}-old`, t - 1);
  const cmd = `cmd-${id}`;
  db.prepare("INSERT INTO commands(id, ts, target_count, kind, body) VALUES (?,?,1,'preset','status')").run(cmd, t);
  db.prepare('INSERT INTO command_results(command_id, station_id, exit_code) VALUES (?,?,0)').run(cmd, id);
  db.prepare('INSERT INTO earn_snapshots(uuid, ts, earned) VALUES (?,?,1)').run(uuid, t);
  db.prepare('INSERT INTO earn_checkpoints(uuid, hour_ts, ts, earned) VALUES (?,?,?,1)').run(uuid, t, t);
}

const del = (app: FastifyInstance, name: string, h: Record<string, string>, payload: unknown) =>
  app.inject({ method: 'DELETE', url: `/api/stations/${name}`, headers: h, payload: payload as object });

describe('DELETE /api/stations/:name', () => {
  it('STATION_CHILD_TABLES lists exactly the tables with a foreign key to stations', async () => {
    const { db } = await setup();
    expect([...STATION_CHILD_TABLES].sort()).toEqual(childTables(db));
    expect(childTables(db)).toEqual(expect.arrayContaining(['samples', 'sample_rollups', 'events', 'outages', 'command_results', 'station_link', 'link_history', 'ip_history', 'station_uuid_history']));
  });

  it('needs a session and the CSRF header; nothing is deleted', async () => {
    const { app, db } = await setup();
    db.prepare("INSERT INTO stations(name, token_hash) VALUES ('s1','h')").run();
    const { cookie } = await login(app);
    expect((await del(app, 's1', {}, { confirm: 's1' })).statusCode).toBe(401);
    expect((await del(app, 's1', { cookie }, { confirm: 's1' })).statusCode).toBe(403);
    expect((await del(app, 's1', { cookie, 'x-csrf-token': 'wrong' }, { confirm: 's1' })).statusCode).toBe(403);
    expect(idOf(db, 's1')).toBeDefined();
    expect(audits(db, 'station_delete')).toEqual([]);
  });

  it('confirm !== name -> 400 and nothing is deleted; unknown station -> 404', async () => {
    const { app, db } = await setup();
    db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES ('s1','u1','h')").run();
    populate(db, idOf(db, 's1')!, 'u1');
    const { cookie, csrf } = await login(app);
    const h = { cookie, 'x-csrf-token': csrf };
    for (const payload of [{ confirm: 'S1' }, { confirm: 's1 ' }, { confirm: '' }, {}, { confirm: 1 }, { confirm: 's1', extra: true }, { confirm: 's1', uninstall_agent: 'yes' }]) {
      expect((await del(app, 's1', h, payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(idOf(db, 's1')).toBeDefined();
    for (const t of STATION_CHILD_TABLES) expect((db.prepare(`SELECT count(*) c FROM ${t}`).get() as { c: number }).c, t).toBe(1);
    expect(audits(db, 'station_delete')).toEqual([]);
    expect((await del(app, 'nope', h, { confirm: 'nope' })).statusCode).toBe(404);
  });

  it('deletes the station and every dependent row in one go; audit kept; earn_* by uuid kept; FK check clean', async () => {
    const { app, db } = await setup();
    db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES ('s1','u1','h'), ('s2','u2','h')").run();
    const id1 = idOf(db, 's1')!, id2 = idOf(db, 's2')!;
    populate(db, id1, 'u1');
    populate(db, id2, 'u2');
    db.prepare("INSERT INTO audit(ts, action, detail_json) VALUES (1,'old','{\"station\":\"s1\"}')").run();
    const { cookie, csrf } = await login(app);
    const auditBefore = (db.prepare('SELECT count(*) c FROM audit').get() as { c: number }).c;
    const r = await del(app, 's1', { cookie, 'x-csrf-token': csrf }, { confirm: 's1' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ deleted: true, agentUninstall: 'not_requested' });
    expect(idOf(db, 's1')).toBeUndefined();
    for (const t of childTables(db)) {
      expect((db.prepare(`SELECT count(*) c FROM ${t} WHERE station_id=?`).get(id1) as { c: number }).c, t).toBe(0);
      expect((db.prepare(`SELECT count(*) c FROM ${t} WHERE station_id=?`).get(id2) as { c: number }).c, t).toBe(1);
    }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect((db.prepare("SELECT count(*) c FROM earn_snapshots WHERE uuid='u1'").get() as { c: number }).c).toBe(1);
    expect((db.prepare("SELECT count(*) c FROM earn_checkpoints WHERE uuid='u1'").get() as { c: number }).c).toBe(1);
    expect((db.prepare('SELECT count(*) c FROM commands').get() as { c: number }).c).toBe(2); // history of the command itself stays
    expect((db.prepare('SELECT count(*) c FROM audit').get() as { c: number }).c).toBe(auditBefore + 1);
    const [a] = audits(db, 'station_delete');
    expect(a).toEqual({ station: 's1', agentUninstall: 'not_requested', uuids: ['u1', 'u1-old'] });
    // A second delete is a 404, not a crash.
    expect((await del(app, 's1', { cookie, 'x-csrf-token': csrf }, { confirm: 's1' })).statusCode).toBe(404);
  });

  it('an online agent is closed with 4403 "removed"; uninstall_agent:false sends no command', async () => {
    const { app, db, agent } = await setup();
    const a = await agent('stb-a', 'sdk-node-a');
    a.sample();
    await a.sync();
    const closed = new Promise<{ code: number; reason: string }>((res) => a.ws.once('close', (code, reason) => res({ code, reason: reason.toString() })));
    const { cookie, csrf } = await login(app);
    const r = await del(app, 'stb-a', { cookie, 'x-csrf-token': csrf }, { confirm: 'stb-a', uninstall_agent: false });
    expect(r.json()).toEqual({ deleted: true, agentUninstall: 'not_requested' });
    expect(await closed).toEqual({ code: 4403, reason: 'removed' });
    expect(a.cmds).toEqual([]);
    expect(idOf(db, 'stb-a')).toBeUndefined();
  });

  it('uninstall_agent with the agent online sends agent_uninstall (audited) before deleting; ok result reported', async () => {
    const { app, db, agent } = await setup();
    const a = await agent('stb-a', 'sdk-node-a');
    let existedAtCmd: boolean | null = null;
    a.ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as Record<string, unknown>;
      if (m.t !== 'cmd') return;
      existedAtCmd = !!idOf(db, 'stb-a');
      a.replyCmd(String(m.id), 0);
    });
    const closed = new Promise<number>((res) => a.ws.once('close', (code) => res(code)));
    const { cookie, csrf } = await login(app);
    const r = await del(app, 'stb-a', { cookie, 'x-csrf-token': csrf }, { confirm: 'stb-a', uninstall_agent: true });
    expect(r.json()).toEqual({ deleted: true, agentUninstall: 'ok' });
    expect(a.cmds).toHaveLength(1);
    expect(a.cmds[0]).toMatchObject({ t: 'cmd', kind: 'preset', name: 'agent_uninstall', timeout_s: 30 });
    expect(existedAtCmd).toBe(true);
    expect(await closed).toBe(4403);
    expect(idOf(db, 'stb-a')).toBeUndefined();
    expect(audits(db, 'agent_uninstall')[0]).toMatchObject({ targets: ['stb-a'], kind: 'preset', command: 'agent_uninstall' });
    expect(audits(db, 'station_delete')[0]).toMatchObject({ station: 'stb-a', agentUninstall: 'ok', uuids: ['sdk-node-a'] });
  });

  it('a failed or silent uninstall does not stop the delete (agentUninstall: failed)', async () => {
    const { app, db, agent } = await setup();
    const fails = await agent('stb-f', null);
    fails.autoReply = 1;
    const silent = await agent('stb-s', null);
    const { cookie, csrf } = await login(app);
    const h = { cookie, 'x-csrf-token': csrf };
    const r1 = await del(app, 'stb-f', h, { confirm: 'stb-f', uninstall_agent: true });
    expect(r1.json()).toEqual({ deleted: true, agentUninstall: 'failed' });
    const t0 = performance.now();
    const r2 = await del(app, 'stb-s', h, { confirm: 'stb-s', uninstall_agent: true });
    expect(r2.json()).toEqual({ deleted: true, agentUninstall: 'failed' });
    expect(performance.now() - t0).toBeLessThan(5000); // bounded by uninstallWaitMs, not the 30 s preset timeout
    expect(silent.cmds).toHaveLength(1);
    expect(idOf(db, 'stb-f')).toBeUndefined();
    expect(idOf(db, 'stb-s')).toBeUndefined();
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('uninstall_agent with the agent offline: skipped_offline, station still deleted', async () => {
    const { app, db } = await setup();
    db.prepare("INSERT INTO stations(name, token_hash) VALUES ('s1','h')").run();
    const { cookie, csrf } = await login(app);
    const r = await del(app, 's1', { cookie, 'x-csrf-token': csrf }, { confirm: 's1', uninstall_agent: true });
    expect(r.json()).toEqual({ deleted: true, agentUninstall: 'skipped_offline' });
    expect(idOf(db, 's1')).toBeUndefined();
    expect(audits(db, 'agent_uninstall')).toEqual([]);
  });

  it('a deleted station\'s agent reconnecting with its old per-station token is rejected 4401 and not re-created', async () => {
    const { app, db, agent, port } = await setup();
    const a = await agent('stb-a', 'sdk-node-a');
    const { cookie, csrf } = await login(app);
    const closed = new Promise<number>((res) => a.ws.once('close', (code) => res(code)));
    expect((await del(app, 'stb-a', { cookie, 'x-csrf-token': csrf }, { confirm: 'stb-a' })).statusCode).toBe(200);
    expect(await closed).toBe(4403);
    // The agent now holds the per-station token issued at enrollment (not the enroll token).
    const oldToken = (a as unknown as { token: string }).token;
    expect(oldToken).not.toBe(ENROLL);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agent`);
    const frames: Record<string, unknown>[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(d.toString()) as Record<string, unknown>));
    await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
    const rejected = new Promise<number>((res) => ws.once('close', (code) => res(code)));
    ws.send(JSON.stringify({ t: 'hello', station: 'stb-a', token: oldToken, earnapp_uuid: 'sdk-node-a', agent_version: 't' }));
    expect(await rejected).toBe(4401);
    expect(frames).toEqual([]); // no `enrolled`: the old token never re-enrolls the station
    expect(idOf(db, 'stb-a')).toBeUndefined();
  });

  it('U6 fix: emits station_deleted (id, name) after the delete, and an open browser terminal of that station is closed', async () => {
    const { app, db, deps, port, agent } = await setup();
    const a = await agent('stb-a', null);
    const id = idOf(db, 'stb-a')!;
    const events: [number, string, boolean][] = [];
    deps.bus.on('station_deleted', (sid, name) => events.push([sid, name, !!idOf(db, name)]));
    const { cookie, csrf } = await login(app);
    const term = new WebSocket(`ws://127.0.0.1:${port}/terminal/stb-a`, { headers: { cookie } });
    const frames: string[] = [];
    term.on('message', (d, bin) => { if (!bin) frames.push(d.toString()); });
    await new Promise<void>((res, rej) => { term.once('open', () => res()); term.once('error', rej); });
    await waitFor(() => a.received.some((m) => m.t === 'pty_open'), 3000, 'pty_open at the agent');
    const closed = new Promise<{ code: number; reason: string }>((res) => term.once('close', (code, reason) => res({ code, reason: reason.toString() })));
    expect((await del(app, 'stb-a', { cookie, 'x-csrf-token': csrf }, { confirm: 'stb-a' })).statusCode).toBe(200);
    expect(events).toEqual([[id, 'stb-a', false]]); // emitted once, after the row is gone
    expect(await closed).toEqual({ code: 1011, reason: 'station removed' });
    expect(frames.at(-1)).toBe('STB dihapus');
  });

  it('U6 fix: an invalid station name is a 404 without an audit entry; rejected audits carry the valid name only', async () => {
    const { app, db } = await setup();
    const { cookie, csrf } = await login(app);
    const h = { cookie, 'x-csrf-token': csrf };
    const long = 'x'.repeat(65);
    expect((await del(app, long, h, { confirm: long })).statusCode).toBe(404);
    expect((await del(app, 'bad%20name', h, { confirm: 'x' })).statusCode).toBe(404);
    expect(audits(db, 'station_delete_rejected')).toEqual([]);
    expect((await del(app, 'stb-z', h, { confirm: 'nope' })).statusCode).toBe(400);
    expect(audits(db, 'station_delete_rejected')).toEqual([{ station: 'stb-z', reason: 'confirmation required' }]);
  });

  it('closeStation returns false for a station without a socket', () => {
    expect(closeStation('nobody-here', 4403, 'removed')).toBe(false);
  });
});
