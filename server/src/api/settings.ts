import type { Database } from 'better-sqlite3';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { encrypt, decrypt } from '../secrets.js';
import { DEFAULT_TZ, isValidTz, parseHHMM } from '../analytics/dayBoundary.js';
import type { SettingsPatch, SettingsView, SessionProviderKind } from './types.js';

export const DEFAULT_IDLE_CYCLES = 3;
export const DEFAULT_DAY_START = '07:15';
export const DEFAULT_EARN_START_MIN = 20;
export const DEFAULT_EARN_END_MIN = 30;

const nullableStr = (max: number) => z.string().trim().min(1).max(max).nullable();

export const SettingsPatchSchema = z.object({
  session_provider: z.enum(['chrome-cdp', 'manual-cookie']).optional(),
  cdp_url: z.string().trim().url().max(512).refine((u) => /^(https?|wss?):\/\//.test(u), 'http(s) or ws(s) URL').nullable().optional(),
  earnapp_cookie: nullableStr(16_384).optional(),
  telegram_token: nullableStr(256).optional(),
  telegram_chat_id: nullableStr(64).optional(),
  enroll_token: z.string().min(16).max(256).nullable().optional(),
  idle_cycles: z.number().int().min(1).max(24).optional(),
  day_start: z.string().refine((v) => parseHHMM(v) !== null, 'HH:MM 24 jam').optional(),
  tz: z.string().refine(isValidTz, 'zona waktu IANA tidak valid').optional(),
  earn_window_start_min: z.number().int().min(0).max(59).optional(),
  earn_window_end_min: z.number().int().min(0).max(59).optional(),
  notify_backup_wifi: z.boolean().optional(),
  auto_repair_global: z.boolean().optional(),
  auto_repair_kill_switch: z.boolean().optional(),
  auto_repair_groups: z.array(z.string().trim().min(1).max(64)).max(200).optional(),
  stations: z.array(z.object({
    name: z.string(),
    auto_repair: z.boolean().optional(),
    group_name: z.string().trim().min(1).max(64).nullable().optional(),
  }).strict()).max(1000).optional(),
}).strict();

export class SettingsError extends Error {}

/** Encrypted at rest with APP_SECRET; never returned by `view()`. */
const SECRET_KEYS = ['earnapp_cookie', 'telegram_token'] as const;

/**
 * Typed access to the `settings` table (plus per-station flags in `stations`).
 * Readers always go to the DB, so a change takes effect on the next use (hot swap).
 */
export class SettingsService {
  constructor(private db: Database, private appSecret: string) {}

  private raw(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string | null } | undefined;
    return r?.value ?? null;
  }

  private put(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM settings WHERE key=?').run(key);
    else this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  }

  private secret(key: (typeof SECRET_KEYS)[number]): string | null {
    const blob = this.raw(key);
    if (!blob) return null;
    try { return decrypt(blob, this.appSecret); } catch { return null; } // wrong APP_SECRET / corrupt blob
  }

  private bool(key: string): boolean { return this.raw(key) === '1'; }

  providerKind(): SessionProviderKind { return this.raw('session_provider') === 'chrome-cdp' ? 'chrome-cdp' : 'manual-cookie'; }
  cdpUrl(): string | null { return this.raw('cdp_url'); }
  cookie(): string | null { return this.secret('earnapp_cookie'); }

  telegram(): { token: string; chatId: string } | null {
    const token = this.secret('telegram_token');
    const chatId = this.raw('telegram_chat_id');
    return token && chatId ? { token, chatId } : null;
  }

  private int(key: string, def: number, min: number, max: number): number {
    const raw = this.raw(key);
    const n = raw === null ? NaN : Number(raw);
    return Number.isInteger(n) && n >= min && n <= max ? n : def;
  }

  idleCycles(): number { return this.int('idle_cycles', DEFAULT_IDLE_CYCLES, 1, 24); }
  /** TEMPORARY (Task U3 replaces the time-based idle check by cycles): derived so old status code keeps compiling. */
  dayStart(): string { const v = this.raw('day_start'); return v !== null && parseHHMM(v) ? v : DEFAULT_DAY_START; }
  /** An invalid stored zone never propagates: falls back to Asia/Jakarta. */
  tz(): string { const v = this.raw('tz'); return v !== null && isValidTz(v) ? v : DEFAULT_TZ; }
  earnWindow(): { startMin: number; endMin: number } {
    const startMin = this.int('earn_window_start_min', DEFAULT_EARN_START_MIN, 0, 59);
    const endMin = this.int('earn_window_end_min', DEFAULT_EARN_END_MIN, 0, 59);
    return startMin < endMin ? { startMin, endMin } : { startMin: DEFAULT_EARN_START_MIN, endMin: DEFAULT_EARN_END_MIN };
  }

  /** Telegram notice for backup Wi-Fi switches; on unless explicitly turned off. */
  notifyBackupWifi(): boolean { return this.raw('notify_backup_wifi') !== '0'; }

  killSwitch(): boolean { return this.bool('auto_repair_kill_switch'); }

  private groups(): string[] {
    try {
      const v = JSON.parse(this.raw('auto_repair_groups') ?? '[]') as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch { return []; }
  }

  /** True while the station's `maintenance_until` lies in the future. */
  inMaintenance(station: string, now = Date.now()): boolean {
    const r = this.db.prepare('SELECT maintenance_until m FROM stations WHERE name=?').get(station) as { m: number | null } | undefined;
    return r?.m != null && r.m > now;
  }

  /** Auto repair is on for a station when enabled globally, for its group, or for the station itself; never during maintenance. */
  isAutoRepair(station: string): boolean {
    if (this.inMaintenance(station)) return false;
    if (this.bool('auto_repair_global')) return true;
    const r = this.db.prepare('SELECT auto_repair a, group_name g FROM stations WHERE name=?').get(station) as { a: number; g: string | null } | undefined;
    if (!r) return false;
    return r.a === 1 || (r.g !== null && this.groups().includes(r.g));
  }

  session(): { status: 'valid' | 'expired' | 'error'; checkedAt: number | null } {
    const s = this.raw('earnapp_session_status');
    const at = this.raw('earnapp_session_checked_at');
    return { status: s === 'valid' || s === 'expired' ? s : 'error', checkedAt: at ? Number(at) : null };
  }

  view(): SettingsView {
    const stations = this.db.prepare('SELECT name, auto_repair a, group_name g FROM stations ORDER BY name').all() as { name: string; a: number; g: string | null }[];
    return {
      session_provider: this.providerKind(),
      cdp_url: this.cdpUrl(),
      cookie_set: this.raw('earnapp_cookie') !== null,
      telegram_token_set: this.raw('telegram_token') !== null,
      telegram_chat_id: this.raw('telegram_chat_id'),
      enroll_token_set: this.raw('enroll_token') !== null,
      idle_cycles: this.idleCycles(),
      day_start: this.dayStart(),
      tz: this.tz(),
      earn_window_start_min: this.earnWindow().startMin,
      earn_window_end_min: this.earnWindow().endMin,
      notify_backup_wifi: this.notifyBackupWifi(),
      auto_repair_global: this.bool('auto_repair_global'),
      auto_repair_kill_switch: this.killSwitch(),
      auto_repair_groups: this.groups(),
      stations: stations.map((s) => ({ name: s.name, auto_repair: s.a === 1, group_name: s.g })),
    };
  }

  /** Validates and applies a patch atomically. Returns the changed keys (never values). Throws SettingsError. */
  update(input: unknown): string[] {
    const r = SettingsPatchSchema.safeParse(input);
    if (!r.success) throw new SettingsError(r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    const p: SettingsPatch = r.data;
    const changed: string[] = [];
    const getSt = this.db.prepare('SELECT id FROM stations WHERE name=?');
    for (const s of p.stations ?? []) if (!getSt.get(s.name)) throw new SettingsError(`unknown station: ${s.name}`);
    if (p.earn_window_start_min !== undefined || p.earn_window_end_min !== undefined) {
      const cur = this.earnWindow();
      const a = p.earn_window_start_min ?? cur.startMin, b = p.earn_window_end_min ?? cur.endMin;
      if (a >= b) throw new SettingsError('earn_window_start_min: harus lebih kecil dari earn_window_end_min');
    }
    this.db.transaction(() => {
      if (p.session_provider !== undefined) { this.put('session_provider', p.session_provider); changed.push('session_provider'); }
      if (p.cdp_url !== undefined) { this.put('cdp_url', p.cdp_url); changed.push('cdp_url'); }
      for (const k of SECRET_KEYS) {
        const v = p[k];
        if (v === undefined) continue;
        this.put(k, v === null ? null : encrypt(v, this.appSecret));
        changed.push(k);
      }
      if (p.telegram_chat_id !== undefined) { this.put('telegram_chat_id', p.telegram_chat_id); changed.push('telegram_chat_id'); }
      // Only the hash is stored; ingest compares sha256(agent token) against it.
      if (p.enroll_token !== undefined) {
        this.put('enroll_token', p.enroll_token === null ? null : `sha256:${createHash('sha256').update(p.enroll_token).digest('hex')}`);
        changed.push('enroll_token');
      }
      for (const k of ['idle_cycles', 'earn_window_start_min', 'earn_window_end_min'] as const) {
        if (p[k] !== undefined) { this.put(k, String(p[k])); changed.push(k); }
      }
      for (const k of ['day_start', 'tz'] as const) {
        if (p[k] !== undefined) { this.put(k, p[k]!); changed.push(k); }
      }
      if (p.notify_backup_wifi !== undefined) { this.put('notify_backup_wifi', p.notify_backup_wifi ? '1' : '0'); changed.push('notify_backup_wifi'); }
      for (const k of ['auto_repair_global', 'auto_repair_kill_switch'] as const) {
        if (p[k] !== undefined) { this.put(k, p[k] ? '1' : '0'); changed.push(k); }
      }
      if (p.auto_repair_groups !== undefined) { this.put('auto_repair_groups', JSON.stringify([...new Set(p.auto_repair_groups)])); changed.push('auto_repair_groups'); }
      for (const s of p.stations ?? []) {
        if (s.auto_repair !== undefined) this.db.prepare('UPDATE stations SET auto_repair=? WHERE name=?').run(s.auto_repair ? 1 : 0, s.name);
        if (s.group_name !== undefined) this.db.prepare('UPDATE stations SET group_name=? WHERE name=?').run(s.group_name, s.name);
        changed.push(`stations.${s.name}`);
      }
    })();
    return changed;
  }
}
