import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { z } from 'zod';
import type { Database } from 'better-sqlite3';
import type { Bus } from '../bus.js';
import type { CmdResult, Cmd } from '../protocol.js';
import { writeAudit, type Audit } from '../audit.js';
import type { SessionStore } from '../auth/session.js';
import { LoginLimiter } from '../auth/limiter.js';
import { cidrMatcher } from '../config.js';
import { SESSION_TTL_MS } from '../auth/session.js';
import { verifyPassword } from '../auth/password.js';
import { totpMatchStep, TotpReplayGuard } from '../auth/totp.js';
import { dispatch, ConfirmationError, type DispatchRun } from '../commands/dispatcher.js';
import { CommandStore } from '../commands/store.js';
import { PRESET_LABELS, PRESETS, presetDanger } from '../commands/presets.js';
import { openBreakGlass, type PtyStream } from '../commands/breakglass.js';
import type { StationSend } from '../commands/terminal.js';
import { REENROLL, STATION_RE, closeStation, isStationConnected } from '../ingest/ws.js';
import { stationUuids } from '../earnapp/uuidHistory.js';
import { SettingsError, type SettingsService } from './settings.js';
import { buildOverview, buildStationDetail, type RuntimeState } from './overview.js';
import type { LiveHub } from './live.js';
import { attachBrowserSockets, closeSockets, SESSION_COOKIE } from './sockets.js';
import type { AuditEntry, CommandLine } from './types.js';

export interface AppDeps {
  db: Database;
  bus: Bus;
  settings: SettingsService;
  sessions: SessionStore;
  limiter: LoginLimiter;
  /** Cap on login failures across all IPs (key '*'); default 20 per 15 min. */
  globalLimiter?: LoginLimiter;
  /** IPv4 CIDRs whose client IPs are exempt from the global cap (still per-IP limited). */
  loginAllowlist?: string[];
  auth: { passwordHash: string; totpSecret: string };
  /** Dispatcher transport: send one cmd to a station and await its result (createSender). */
  send: (station: string, cmd: Cmd) => Promise<CmdResult>;
  /** Raw station messaging for PTY sessions (sendToStation). */
  stationSend: StationSend;
  repair: { manualRepair(station: string): Promise<void> };
  live: LiveHub;
  state: RuntimeState;
  openBreakGlass?: (station: string) => PtyStream;
  /** Command history (shared with the repair runner); default: a store on `db`. */
  commands?: CommandStore;
  cookieSecure?: boolean;
  /**
   * Honor X-Forwarded-* from this many trusted proxy hops (true = 1). The client IP is then the
   * entry appended by the nearest trusted proxy, not the client-controlled left-most one.
   */
  trustProxy?: boolean | number;
  /** Built UI (web/dist); served with SPA fallback when it exists. */
  staticDir?: string | null;
  now?: () => number;
  logger?: boolean;
  /** NDJSON keep-alive interval (default HEARTBEAT_MS). */
  heartbeatMs?: number;
  /** Agent socket control for DELETE /api/stations/:name (default: the ingest module's live sockets). */
  agents?: { isConnected(station: string): boolean; close(station: string, code: number, reason: string): boolean };
  /** How long DELETE waits for the agent_uninstall result (default UNINSTALL_WAIT_MS). */
  uninstallWaitMs?: number;
}

/**
 * Every table holding rows of one station (foreign key to stations.id). A station delete removes
 * them in one transaction; deleteStation.test.ts checks this list against the live schema.
 * `audit` and the uuid-keyed earn_* tables are kept on purpose (retention prunes earn_*).
 */
export const STATION_CHILD_TABLES = [
  'samples', 'sample_rollups', 'events', 'outages', 'command_results', 'ip_history',
  'station_link', 'link_history', 'station_uuid_history',
] as const;
export const UNINSTALL_WAIT_MS = 15_000;
export type AgentUninstall = 'ok' | 'failed' | 'skipped_offline' | 'not_requested';

const MUTATING = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);
const MAX_TARGETS = 1000;
/**
 * Per-command timeout cap. Cloudflare drops a proxied response that is idle for 100 s; the
 * heartbeat lines below keep long commands alive, and 10 minutes bounds how long a bulk run may
 * hold an HTTP request (results are persisted regardless; see GET /api/commands/:id). The request
 * timeoutS applies to shell scripts only: presets always run with their own PRESETS timeoutS.
 */
export const MAX_TIMEOUT_S = 600;
export const HEARTBEAT_MS = 15_000;

const LoginBody = z.object({ password: z.string().min(1).max(1024), totp: z.string().max(16) });
const CommandBody = z.object({
  targets: z.array(z.string().min(1).max(64)).min(1).max(MAX_TARGETS),
  spec: z.object({ kind: z.enum(['preset', 'shell']), name: z.string().max(64).optional(), script: z.string().max(65_536).optional() }).strict(),
  timeoutS: z.number().int().min(1).max(MAX_TIMEOUT_S).optional(),
  confirm: z.number().int().optional(),
}).strict();
const RepairBody = z.object({ targets: z.array(z.string().min(1).max(64)).min(1).max(MAX_TARGETS), confirm: z.number().int().optional() }).strict();
const HistoryQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().optional() });
const AuditQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), before: z.coerce.number().int().optional() });
const DeleteStationBody = z.object({ confirm: z.string().max(64), uninstall_agent: z.boolean().optional() }).strict();

declare module 'fastify' {
  interface FastifyRequest { sessionId?: string }
}

const registered = new WeakMap<FastifyInstance, { method: string; url: string }[]>();

/** Every route registered on an app built by buildApp (method + path pattern). */
export function listRoutes(app: FastifyInstance): { method: string; url: string }[] {
  return [...(registered.get(app) ?? [])];
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const now = deps.now ?? Date.now;
  const hops = deps.trustProxy === true ? 1 : typeof deps.trustProxy === 'number' && deps.trustProxy > 0 ? deps.trustProxy : 0;
  const app = Fastify({ logger: deps.logger ?? false, trustProxy: hops > 0 ? (_addr: string, hop: number) => hop < hops : false, bodyLimit: 256 * 1024 });
  const routes: { method: string; url: string }[] = [];
  registered.set(app, routes);
  app.addHook('onRoute', (r) => { for (const m of [r.method].flat()) routes.push({ method: m, url: r.url }); });
  const globalLimiter = deps.globalLimiter ?? new LoginLimiter(20, 15 * 60_000);
  const allowlisted = cidrMatcher(deps.loginAllowlist ?? []);
  const audit = (a: Audit) => writeAudit(deps.db, a);
  const getSetting = deps.db.prepare('SELECT value FROM settings WHERE key=?');
  const putSetting = deps.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  // Persisted so a code cannot be replayed across a restart either.
  const totpGuard = new TotpReplayGuard(
    () => { const v = (getSetting.get('totp_last_step') as { value: string } | undefined)?.value; return v ? Number(v) : null; },
    (s) => { putSetting.run('totp_last_step', String(s)); },
  );
  const stationExists = deps.db.prepare('SELECT 1 FROM stations WHERE name=?');
  const unknownTargets = (targets: string[]) => [...new Set(targets)].filter((t) => !stationExists.get(t));
  const overview = () => buildOverview(deps.db, deps.settings, deps.state, now());
  const store = deps.commands ?? new CommandStore(deps.db, now);
  const agents = deps.agents ?? { isConnected: isStationConnected, close: closeStation };
  const stationId = deps.db.prepare('SELECT id FROM stations WHERE name=?');
  /** One transaction: every dependent row, the station row, and the audit entry. */
  const deleteStation = deps.db.transaction((id: number, entry: Audit) => {
    for (const t of STATION_CHILD_TABLES) deps.db.prepare(`DELETE FROM ${t} WHERE station_id=?`).run(id);
    deps.db.prepare('DELETE FROM stations WHERE id=?').run(id);
    audit(entry);
  });
  /** agent_uninstall through the audited dispatcher; waits at most uninstallWaitMs for its result. */
  const uninstallAgent = async (station: string): Promise<'ok' | 'failed'> => {
    let run: DispatchRun;
    try {
      run = dispatch([station], { kind: 'preset', name: 'agent_uninstall' }, { auditAction: 'agent_uninstall', confirm: 1 }, { send: deps.send, audit, store });
    } catch {
      return 'failed';
    }
    let timer: NodeJS.Timeout | undefined;
    const first = (async () => { for await (const item of run) return item; return null; })().catch(() => null);
    const item = await Promise.race([first, new Promise<null>((r) => { timer = setTimeout(() => r(null), deps.uninstallWaitMs ?? UNINSTALL_WAIT_MS); })]);
    clearTimeout(timer);
    if (!item || 'error' in item.result) return 'failed';
    return item.result.exit_code === 0 && !item.result.timed_out ? 'ok' : 'failed';
  };

  void app.register(cookie);

  const bad = (reply: FastifyReply, error: string) => reply.code(400).send({ error });

  app.post('/api/login', async (req, reply) => {
    const ip = req.ip;
    const body = LoginBody.safeParse(req.body);
    if (!body.success) return bad(reply, 'password and totp required');
    const global = !allowlisted(ip);
    if ((global && globalLimiter.blocked('*')) || !deps.limiter.attempt(ip)) return reply.code(429).send({ error: 'too many attempts, try again later' });
    const pwOk = await verifyPassword(body.data.password, deps.auth.passwordHash);
    const step = totpMatchStep(deps.auth.totpSecret, body.data.totp);
    if (!pwOk || step === null || !totpGuard.accept(step)) {
      if (global) globalLimiter.attempt('*');
      audit({ action: 'login_failed', detail: { ip } });
      return reply.code(401).send({ error: 'invalid credentials' });
    }
    deps.limiter.reset(ip);
    const s = deps.sessions.create();
    reply.setCookie(SESSION_COOKIE, s.id, {
      httpOnly: true, sameSite: 'strict', path: '/',
      secure: deps.cookieSecure === true || req.protocol === 'https',
      maxAge: SESSION_TTL_MS / 1000,
    });
    audit({ action: 'login', detail: { ip } });
    return { csrf: s.csrf };
  });

  // Everything else under /api lives in this encapsulated scope; its guard runs for every route
  // matched here, whatever the raw URL spelling (find-my-way decodes the path before matching).
  void app.register(async (api) => {
  api.addHook('onRequest', async (req, reply) => {
    const sid = req.cookies[SESSION_COOKIE];
    if (!sid || !deps.sessions.get(sid)) return reply.code(401).send({ error: 'unauthorized' });
    if (MUTATING.has(req.method)) {
      const h = req.headers['x-csrf-token'];
      if (!deps.sessions.csrfMatches(sid, Array.isArray(h) ? undefined : h)) return reply.code(403).send({ error: 'csrf' });
    }
    req.sessionId = sid;
  });

  api.get('/me', async (req) => ({ csrf: deps.sessions.get(req.sessionId!)!.csrf }));

  api.post('/logout', async (req, reply) => {
    deps.sessions.destroy(req.sessionId!);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.code(204).send();
  });

  api.get('/overview', async () => overview());

  api.get<{ Params: { name: string } }>('/stations/:name', async (req, reply) => {
    const d = buildStationDetail(deps.db, deps.settings, deps.state, req.params.name, now());
    return d ?? reply.code(404).send({ error: 'unknown station' });
  });

  // Allows the shared enroll token to enroll this station once more (agent reinstalled / token
  // lost). The current per-station token stops working; the next enrollment issues a new one.
  api.post<{ Params: { name: string } }>('/stations/:name/reenroll', async (req, reply) => {
    const r = deps.db.prepare('UPDATE stations SET token_hash=? WHERE name=?').run(REENROLL, req.params.name);
    if (r.changes === 0) return reply.code(404).send({ error: 'unknown station' });
    audit({ action: 'station_reenroll', detail: { station: req.params.name } });
    return { ok: true };
  });

  const MaintenanceBody = z.object({ minutes: z.number().int().min(15).max(720).optional() }).strict();

  // Per-station maintenance: alerts + auto repair are suppressed until `maintenance_until`.
  api.post<{ Params: { name: string } }>('/stations/:name/maintenance', async (req, reply) => {
    const b = MaintenanceBody.safeParse(req.body ?? {});
    if (!b.success) return bad(reply, b.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    const minutes = b.data.minutes ?? 60;
    const until = now() + minutes * 60_000;
    const r = deps.db.prepare('UPDATE stations SET maintenance_until=? WHERE name=?').run(until, req.params.name);
    if (r.changes === 0) return reply.code(404).send({ error: 'unknown station' });
    audit({ action: 'maintenance_start', detail: { station: req.params.name, minutes, until } });
    return { maintenanceUntil: until };
  });

  api.delete<{ Params: { name: string } }>('/stations/:name/maintenance', async (req, reply) => {
    const r = deps.db.prepare('UPDATE stations SET maintenance_until=NULL WHERE name=?').run(req.params.name);
    if (r.changes === 0) return reply.code(404).send({ error: 'unknown station' });
    audit({ action: 'maintenance_end', detail: { station: req.params.name } });
    return reply.code(204).send();
  });

  // Permanent delete (spec §4.6). The typed station name is the confirmation; it also covers the
  // high-danger agent_uninstall preset, which is only ever dispatched to this one station.
  api.delete<{ Params: { name: string } }>('/stations/:name', async (req, reply) => {
    const name = req.params.name;
    if (!STATION_RE.test(name)) return reply.code(404).send({ error: 'unknown station' }); // never a valid row; not audited
    const b = DeleteStationBody.safeParse(req.body ?? {});
    if (!b.success || b.data.confirm !== name) {
      audit({ action: 'station_delete_rejected', detail: { station: name, reason: 'confirmation required' } });
      return bad(reply, 'confirmation required: type the station name');
    }
    if (!stationId.get(name)) return reply.code(404).send({ error: 'unknown station' });
    let agentUninstall: AgentUninstall = 'not_requested';
    if (b.data.uninstall_agent) agentUninstall = agents.isConnected(name) ? await uninstallAgent(name) : 'skipped_offline';
    // Re-read after the wait: a concurrent delete may have won meanwhile.
    const row = stationId.get(name) as { id: number } | undefined;
    if (!row) return reply.code(404).send({ error: 'unknown station' });
    const uuids = stationUuids(deps.db, row.id);
    deleteStation(row.id, { action: 'station_delete', detail: { station: name, agentUninstall, uuids } });
    deps.state.repair.delete(name);
    deps.bus.emit('station_deleted', row.id, name); // tracker/repair forget it; its terminals close
    agents.close(name, 4403, 'removed'); // after the delete: the old token no longer authenticates (4401)
    return { deleted: true, agentUninstall };
  });

  api.get('/presets', async () => ({ labels: PRESET_LABELS, presets: PRESETS }));

  api.post('/commands', async (req, reply) => {
    const b = CommandBody.safeParse(req.body);
    if (!b.success) return bad(reply, b.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const targets = [...new Set(b.data.targets)];
    const unknown = unknownTargets(targets);
    if (unknown.length) return bad(reply, `unknown station(s): ${unknown.join(', ')}`);
    // A `high` preset always needs the typed confirmation, even for a single target.
    if (b.data.spec.kind === 'preset' && presetDanger(b.data.spec.name) === 'high' && b.data.confirm !== targets.length) {
      const e = new ConfirmationError(targets.length);
      audit({ action: 'command_rejected', detail: { targets, count: targets.length, kind: 'preset', command: b.data.spec.name, reason: e.message } });
      return reply.code(409).send({ error: e.message, expected: e.expected });
    }
    let run: DispatchRun;
    try {
      run = dispatch(targets, b.data.spec, { timeoutS: b.data.timeoutS, confirm: b.data.confirm }, { send: deps.send, audit, store });
    } catch (e) {
      if (e instanceof ConfirmationError) return reply.code(409).send({ error: e.message, expected: e.expected });
      return bad(reply, (e as Error).message);
    }
    // The stream is only a view: the run and its persistence continue if the client goes away.
    // Heartbeat lines ({"heartbeat":true}) keep nginx/Cloudflare from timing out an idle response.
    const out = new PassThrough();
    const hb = setInterval(() => { if (!out.destroyed) out.write('{"heartbeat":true}\n'); }, deps.heartbeatMs ?? HEARTBEAT_MS);
    out.on('close', () => clearInterval(hb));
    void (async () => {
      try {
        for await (const item of run) {
          if (out.destroyed) break;
          const line: CommandLine = item;
          out.write(JSON.stringify(line) + '\n');
        }
      } finally {
        clearInterval(hb);
        if (!out.destroyed) out.end();
      }
    })();
    return reply.header('x-command-id', run.id).header('x-accel-buffering', 'no')
      .type('application/x-ndjson; charset=utf-8').send(out);
  });

  api.get('/commands', async (req, reply) => {
    const q = HistoryQuery.safeParse(req.query);
    if (!q.success) return bad(reply, 'invalid query');
    return store.list(q.data.limit, q.data.before);
  });

  api.get<{ Params: { id: string } }>('/commands/:id', async (req, reply) => store.get(req.params.id) ?? reply.code(404).send({ error: 'unknown command' }));

  api.post('/repair', async (req, reply) => {
    const b = RepairBody.safeParse(req.body);
    if (!b.success) return bad(reply, 'targets required');
    const targets = [...new Set(b.data.targets)];
    const unknown = unknownTargets(targets);
    if (unknown.length) return bad(reply, `unknown station(s): ${unknown.join(', ')}`);
    // Same gate as /api/commands: more than one STB needs confirm === target count.
    if (targets.length > 1 && b.data.confirm !== targets.length) {
      audit({ action: 'manual_repair_rejected', detail: { targets, count: targets.length, reason: 'confirmation required' } });
      return reply.code(409).send({ error: `confirmation required: type the target count (${targets.length})`, expected: targets.length });
    }
    audit({ action: 'manual_repair', detail: { targets } });
    for (const t of targets) void deps.repair.manualRepair(t).catch(() => {}); // runs the whole ladder in background
    return reply.code(202).send({ started: targets });
  });

  api.get('/settings', async () => deps.settings.view());

  api.put('/settings', async (req, reply) => {
    try {
      const changed = deps.settings.update(req.body);
      audit({ action: 'settings', detail: { changed } }); // keys only, never values
      return deps.settings.view();
    } catch (e) {
      if (e instanceof SettingsError) return bad(reply, e.message);
      throw e;
    }
  });

  api.get('/audit', async (req, reply) => {
    const q = AuditQuery.safeParse(req.query);
    if (!q.success) return bad(reply, 'invalid query');
    const rows = deps.db.prepare('SELECT id, ts, action, detail_json d FROM audit WHERE id < ? ORDER BY id DESC LIMIT ?')
      .all(q.data.before ?? Number.MAX_SAFE_INTEGER, q.data.limit) as { id: number; ts: number; action: string; d: string | null }[];
    return rows.map((r): AuditEntry => {
      let detail: unknown = null;
      try { detail = JSON.parse(r.d ?? 'null'); } catch { /* keep null */ }
      return { id: r.id, ts: r.ts, action: r.action, detail };
    });
  });

  }, { prefix: '/api' });

  if (deps.staticDir && existsSync(deps.staticDir)) {
    void app.register(fastifyStatic, { root: deps.staticDir, wildcard: false });
    app.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => {
      let path = req.url.split('?')[0]!;
      try { path = decodeURIComponent(path); } catch { /* keep raw */ }
      if (req.method === 'GET' && !/^\/+api(\/|$)/i.test(path)) return reply.sendFile('index.html'); // SPA fallback (no data)
      return reply.code(404).send({ error: 'not found' });
    });
  }

  const browserSockets = attachBrowserSockets(app.server, {
    db: deps.db, bus: deps.bus, sessions: deps.sessions, live: deps.live, stationSend: deps.stationSend,
    openBreakGlass: deps.openBreakGlass ?? ((s) => openBreakGlass(s)), audit, overview, trustProxy: hops > 0,
  });

  // Upgraded sockets are not tracked by the HTTP server; without this app.close() never resolves.
  app.addHook('preClose', async () => {
    deps.live.closeAll();
    await closeSockets(browserSockets);
    app.server.closeAllConnections();
  });

  return app;
}
