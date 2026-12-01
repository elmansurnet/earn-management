/**
 * JSON shapes of the HTTP/WS API. The UI (web/) mirrors these types; keep them in sync.
 * Timestamps are epoch milliseconds.
 */
import type { Status } from '../status.js';
import type { Cause } from '../analytics/cause.js';
import type { Outcome } from '../repair/ladder.js';
import type { CmdResult } from '../protocol.js';
import type { LinkMode } from '../analytics/linkMode.js';

export type { Status, Cause, Outcome, LinkMode };

export interface Kpis {
  /** Stations not offline. */
  online: number;
  /** Mapped stations (rows of `stations`). */
  total: number;
  /** Earning since the latest day boundary (day_start in tz), from hourly checkpoints. */
  earnedToday: number;
  /** Mean dashboard uptime (ms) over stations that have a snapshot; 0 when none. */
  avgEarnappUptimeMs: number;
  /** Mean STB uptime (s) over online stations; 0 when none. */
  avgStbUptimeS: number;
  idle: number;
  /** Number of public IPs currently used by two or more online stations. */
  sharedIpCount: number;
  /** Online stations currently on the backup Wi-Fi (informational, not an outage). */
  backupCount: number;
}

export interface StationRow {
  name: string;
  status: Status;
  cpuPct: number | null;
  tempC: number | null;
  uptimeS: number | null;
  earnappUptimeMs: number | null;
  localIp: string | null;
  publicIp: string | null;
  earned24h: number;
  sharedIp: boolean;
  cause?: Cause;
  autoRepair: boolean;
  /** End of the maintenance window (epoch ms) while active, else null. */
  maintenanceUntil: number | null;
  group?: string;
  /** Network mode derived from the agent's `link`; `unknown` when absent or older than 5 minutes. */
  linkMode: LinkMode;
  linkSsid: string | null;
  /** Start of the current link mode (epoch ms). */
  linkSince: number | null;
}

/** Informational notice (never an outage): a station on the backup Wi-Fi or on failover. */
export interface LinkWarning { name: string; kind: 'backup_wifi' | 'failover'; since: number; ssid: string | null; reason: string | null }

export interface AttentionItem {
  name: string;
  status: 'disconnected' | 'offline';
  cause?: Cause;
  /** Start of the open outage, if one is recorded. */
  since: number | null;
  durationMs: number | null;
  repair: { auto: boolean; state?: Outcome };
}

export interface Overview {
  ts: number;
  kpis: Kpis;
  stations: StationRow[];
  /** Dashboard devices with no matching station (not listed in `stations`). */
  unmapped: number;
  attention: AttentionItem[];
  ipRanking: { ip: string; earned7d: number }[];
  sharedIps: { ip: string; stations: string[] }[];
  session: { status: 'valid' | 'expired' | 'error'; checkedAt: number | null };
  warnings: LinkWarning[];
  /** Latest day boundary (epoch ms). */
  dayStart: number;
  /** Human label of the configured day boundary, e.g. "07:15 WIB" (shown next to "Earning hari ini"). */
  dayStartLabel: string;
  /** ts of the newest earning checkpoint; null when none yet. */
  lastEarnUpdate: number | null;
  /** Withdrawals detected in the last 7 days (newest first); informational, never negative earnings. */
  withdrawals: { name: string; ts: number; before: number; after: number }[];
}

export interface SamplePoint {
  ts: number; cpuPct: number | null; tempC: number | null; uptimeS: number | null; earnappActive: boolean;
}

export interface StationDetail {
  station: StationRow;
  /** Raw samples of the last 24 h, oldest first. */
  samples: SamplePoint[];
  ipHistory: { ip: string; from: number; to: number | null }[];
  outages: { from: number; to: number | null; cause: Cause | null; kind: Status | null; evidence: { ts: number; kind: string }[] }[];
  /** Agent events of the last 24 h, newest first. */
  events: { ts: number; kind: string; detail: string | null }[];
  linkHistory: { from: number; to: number | null; mode: LinkMode; ssid: string | null; reason: string | null }[];
  /** Configured primary / backup SSID from the latest link report (station_link); null when unknown. */
  primarySsid: string | null;
  backupSsid: string | null;
}

export type SessionProviderKind = 'chrome-cdp' | 'manual-cookie';

export interface SettingsView {
  session_provider: SessionProviderKind;
  cdp_url: string | null;
  cookie_set: boolean;
  telegram_token_set: boolean;
  telegram_chat_id: string | null;
  enroll_token_set: boolean;
  idle_cycles: number;
  day_start: string;
  tz: string;
  earn_window_start_min: number;
  earn_window_end_min: number;
  notify_backup_wifi: boolean;
  auto_repair_global: boolean;
  auto_repair_kill_switch: boolean;
  auto_repair_groups: string[];
  stations: { name: string; auto_repair: boolean; group_name: string | null }[];
}

/** PUT /api/settings body: every field optional; `null` clears a value. Secrets are write-only. */
export interface SettingsPatch {
  session_provider?: SessionProviderKind;
  cdp_url?: string | null;
  earnapp_cookie?: string | null;
  telegram_token?: string | null;
  telegram_chat_id?: string | null;
  enroll_token?: string | null;
  idle_cycles?: number;
  day_start?: string;
  tz?: string;
  earn_window_start_min?: number;
  earn_window_end_min?: number;
  notify_backup_wifi?: boolean;
  auto_repair_global?: boolean;
  auto_repair_kill_switch?: boolean;
  auto_repair_groups?: string[];
  stations?: { name: string; auto_repair?: boolean; group_name?: string | null }[];
}

/** One NDJSON line of POST /api/commands. */
export interface CommandLine { station: string; result: CmdResult | { error: string } }

/** GET /api/commands: one row per command (newest first). */
export interface CommandSummary {
  id: string; ts: number; kind: string; body: string | null; source: string | null;
  targets: string[]; done: number; failed: number;
}
export interface CommandResultRow {
  station: string; ts: number | null; exitCode: number | null; stdout: string; stderr: string;
  timedOut: boolean; error: string | null; truncated: boolean;
}
/** GET /api/commands/:id: per-station results (output truncated to 16 KB per stream). */
export interface CommandDetail extends CommandSummary { results: CommandResultRow[] }

export interface AuditEntry { id: number; ts: number; action: string; detail: unknown }

/** Messages pushed on the /live WebSocket. */
export type LiveMessage =
  | { type: 'overview'; data: Overview }
  | { type: 'status_change'; station: string; from: Status | null; to: Status; cause?: Cause; ts: number };
