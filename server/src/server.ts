import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from './config.js';
import { openDb } from './db/index.js';
import { Bus } from './bus.js';
import { writeAudit, type Audit } from './audit.js';
import { attachIngest, sendToStation } from './ingest/ws.js';
import type { FastifyInstance } from 'fastify';
import { Poller } from './earnapp/poller.js';
import { AlertEngine } from './alerts/engine.js';
import { RepairController } from './repair/ladder.js';
import { createSender } from './commands/sender.js';
import { CommandStore } from './commands/store.js';
import { SessionStore } from './auth/session.js';
import { LoginLimiter } from './auth/limiter.js';
import { buildApp } from './api/routes.js';
import { SettingsService } from './api/settings.js';
import { LiveHub } from './api/live.js';
import { closeSockets } from './api/sockets.js';
import { buildOverview, type RuntimeState } from './api/overview.js';
import { rollupAndPrune } from './retention.js';
import { SwitchingProvider, StatusTracker, STARTUP_GRACE_MS, dailySummaryData, makeRepairRun, scheduleDaily, serialize, telegramSender } from './wiring.js';
import { loadStationStates } from './api/stationState.js';

export const POLL_MS = 5 * 60_000;
export const TRACK_MS = 30_000;
export const FLUSH_MS = 30_000;
export const LIVE_MS = 15_000;
export const PURGE_MS = 10 * 60_000;
export const RETENTION_MS = 3_600_000;
const SUMMARY_HOUR = 8;

export interface ServerHandle {
  app: FastifyInstance;
  /** Starts listening, then starts the poller. */
  listen(): Promise<void>;
  /** Stops timers and poller, terminates every WebSocket, closes HTTP and the DB. Idempotent. */
  shutdown(): Promise<void>;
}

export interface ServerOptions { logger?: boolean; log?: (msg: string, e?: unknown) => void }

/** Wires every module together (no process-level side effects; see main.ts). */
export function createServer(cfg: Config, opts: ServerOptions = {}): ServerHandle {
  const log = opts.log ?? ((msg: string, e?: unknown) => console.error(msg, e instanceof Error ? e.message : (e ?? '')));
  if (cfg.dbPath !== ':memory:') mkdirSync(dirname(cfg.dbPath), { recursive: true });
  const db = openDb(cfg.dbPath);
  const bus = new Bus();
  const settings = new SettingsService(db, cfg.appSecret);
  const sessions = new SessionStore();
  const limiter = new LoginLimiter(5, 15 * 60_000);
  const live = new LiveHub();
  const state: RuntimeState = { unmapped: 0, repair: new Map() };
  const audit = (a: Audit) => writeAudit(db, a);
  const telegram = telegramSender(settings);

  const stationIdOf = db.prepare('SELECT id FROM stations WHERE name=?');
  const send = createSender(bus, sendToStation, (name) => (stationIdOf.get(name) as { id: number } | undefined)?.id);
  const alerts = new AlertEngine({ send: telegram, windowMs: 2 * 60_000, groupMin: 5, now: Date.now, linkNotify: () => settings.notifyBackupWifi() });
  // AlertEngine.flush must never overlap (also dailySummary, which flushes internally).
  const alertQueue = serialize();
  const flush = () => alertQueue(() => alerts.flush()).catch((e) => log('alert flush failed', e));

  const commands = new CommandStore(db);
  const startedAt = Date.now();
  const currentStatus = (name: string) =>
    loadStationStates(db, Date.now(), settings.idleCycles(), settings.session().status === 'valid').find((s) => s.name === name)?.status ?? null;
  let tracker: StatusTracker | null = null;
  const repair = new RepairController({
    run: makeRepairRun({ send, audit, store: commands }),
    now: Date.now,
    db,
    isAuto: (s) => settings.isAutoRepair(s),
    killSwitch: () => settings.killSwitch(),
    massOutage: () => tracker?.massOutage() ?? false,
    currentStatus,
    notify: (_s, msg) => { telegram(msg).catch((e) => log('repair notify failed', e)); },
    log: (m) => log(m),
  });
  tracker = new StatusTracker({ db, settings, alerts, repair, live, state, audit, startedAt, log: (m) => log(m) });
  bus.on('station_deleted', (_id, name) => { tracker?.forget(name); repair.forget(name); });
  // Backup Wi-Fi is informational: notification only (setting-controlled), never an outage or a repair.
  // Link state is always tracked; notify_backup_wifi only gates sending (inside AlertEngine).
  bus.on('link_mode', (_id, _from, to, ssid, station) => { alerts.reportLink(station, to, ssid); });
  const evaluate = () => { tracker!.evaluate().catch((e) => log('status tracking failed', e)); };
  const pushOverview = () => {
    if (live.size() === 0) return;
    try { live.broadcast({ type: 'overview', data: buildOverview(db, settings, state, Date.now()) }); } catch (e) { log('overview broadcast failed', e); }
  };

  const poller = new Poller(db, new SwitchingProvider(settings), bus, {
    intervalMs: POLL_MS, graceUntil: startedAt + STARTUP_GRACE_MS,
    earnWindow: () => ({ ...settings.earnWindow(), tz: settings.tz() }),
    idleCycles: () => settings.idleCycles(),
  });
  bus.on('poll', (info) => { state.unmapped = info.unmapped; evaluate(); pushOverview(); });

  const here = dirname(fileURLToPath(import.meta.url));
  const app = buildApp({
    db, bus, settings, sessions, limiter, live, state, send, repair, commands,
    auth: { passwordHash: cfg.passwordHash, totpSecret: cfg.totpSecret },
    stationSend: sendToStation,
    cookieSecure: cfg.cookieSecure,
    trustProxy: cfg.trustProxy ? cfg.trustProxyHops : false,
    loginAllowlist: cfg.loginAllowlist,
    staticDir: cfg.webDist ?? join(here, '..', '..', 'web', 'dist'),
    logger: opts.logger ?? true,
  });
  const ingest = attachIngest(app.server, db, bus);
  app.addHook('preClose', async () => { await closeSockets(ingest); });

  const retention = () => { try { rollupAndPrune(db, Date.now()); } catch (e) { log('retention failed', e); } };
  retention();
  const timers = [
    setInterval(evaluate, TRACK_MS),
    setInterval(() => { void flush(); }, FLUSH_MS),
    setInterval(pushOverview, LIVE_MS),
    setInterval(() => sessions.purgeExpired(), PURGE_MS),
    setInterval(retention, RETENTION_MS),
  ];
  const cancelSummary = scheduleDaily(SUMMARY_HOUR, () => {
    const now = Date.now();
    const o = buildOverview(db, settings, state, now);
    return alertQueue(() => alerts.dailySummary(dailySummaryData(db, settings, o, now)))
      .catch((e) => log('daily summary failed', e));
  });

  let stopped: Promise<void> | null = null;
  return {
    app,
    async listen() {
      await app.listen({ port: cfg.port, host: cfg.host });
      poller.start();
    },
    shutdown() {
      stopped ??= (async () => {
        timers.forEach(clearInterval);
        cancelSummary();
        poller.stop();
        await app.close().catch((e) => log('http close failed', e));
        db.close();
      })();
      return stopped;
    },
  };
}
