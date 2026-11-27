import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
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
import { dispatch, ConfirmationError, type DispatchItem } from '../commands/dispatcher.js';
import { PRESET_LABELS } from '../commands/presets.js';
import { openBreakGlass, type PtyStream } from '../commands/breakglass.js';
import type { StationSend } from '../commands/terminal.js';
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
}

const MUTATING = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);
const MAX_TARGETS = 1000;

const LoginBody = z.object({ password: z.string().min(1).max(1024), totp: z.string().max(16) });
const CommandBody = z.object({
  targets: z.array(z.string().min(1).max(64)).min(1).max(MAX_TARGETS),
  spec: z.object({ kind: z.enum(['preset', 'shell']), name: z.string().max(64).optional(), script: z.string().max(65_536).optional() }).strict(),
  timeoutS: z.number().int().min(1).max(3600).optional(),
  confirm: z.number().int().optional(),
}).strict();
const RepairBody = z.object({ targets: z.array(z.string().min(1).max(64)).min(1).max(MAX_TARGETS) }).strict();
const AuditQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), before: z.coerce.number().int().optional() });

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

  api.get('/presets', async () => PRESET_LABELS);

  api.post('/commands', async (req, reply) => {
    const b = CommandBody.safeParse(req.body);
    if (!b.success) return bad(reply, b.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const targets = [...new Set(b.data.targets)];
    const unknown = unknownTargets(targets);
    if (unknown.length) return bad(reply, `unknown station(s): ${unknown.join(', ')}`);
    let items: AsyncIterable<DispatchItem>;
    try {
      items = dispatch(targets, b.data.spec, { timeoutS: b.data.timeoutS, confirm: b.data.confirm }, { send: deps.send, audit });
    } catch (e) {
      if (e instanceof ConfirmationError) return reply.code(409).send({ error: e.message, expected: e.expected });
      return bad(reply, (e as Error).message);
    }
    const id = randomUUID();
    const spec = b.data.spec;
    deps.db.prepare('INSERT INTO commands(id, ts, target_count, kind, body) VALUES (?,?,?,?,?)')
      .run(id, now(), targets.length, spec.kind, (spec.kind === 'preset' ? spec.name : spec.script) ?? null);
    const insResult = deps.db.prepare(`INSERT OR REPLACE INTO command_results(command_id, station_id, exit_code, stdout, stderr, timed_out)
      SELECT ?, id, ?, ?, ?, ? FROM stations WHERE name=?`);
    async function* lines(): AsyncGenerator<string> {
      for await (const item of items) {
        const r = item.result;
        if ('error' in r) insResult.run(id, null, '', r.error, 0, item.station);
        else insResult.run(id, r.exit_code, r.stdout, r.stderr, r.timed_out ? 1 : 0, item.station);
        const line: CommandLine = item;
        yield JSON.stringify(line) + '\n';
      }
    }
    return reply.type('application/x-ndjson; charset=utf-8').send(Readable.from(lines()));
  });

  api.post('/repair', async (req, reply) => {
    const b = RepairBody.safeParse(req.body);
    if (!b.success) return bad(reply, 'targets required');
    const targets = [...new Set(b.data.targets)];
    const unknown = unknownTargets(targets);
    if (unknown.length) return bad(reply, `unknown station(s): ${unknown.join(', ')}`);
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
