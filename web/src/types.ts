/**
 * COPY of the API shapes in server/src/api/types.ts (importing the server file would drag server
 * code and its dependencies into the web type-check). types.test.ts fails when the field names drift.
 * Timestamps are epoch milliseconds.
 */
export type Status = 'earning' | 'idle' | 'disconnected' | 'offline';
export type Cause = 'reboot' | 'link_down' | 'dns_fail' | 'tailscale_down' | 'earnapp_stopped' | 'oom' | 'ip_changed' | 'temp_high' | 'unknown';
export type Outcome = 'started' | 'held' | 'skipped' | 'exhausted';
export type LinkMode = 'primary' | 'backup_wifi' | 'failover' | 'tether' | 'wired' | 'unknown';

export type PresetDanger = 'none' | 'caution' | 'high';
export type PresetCategory = 'EarnApp' | 'WiFi.id' | 'Wi-Fi backup' | 'Jaringan' | 'Sistem';
/** COPY of server/src/commands/presets.ts PresetInfo (GET /api/presets -> {labels, presets}). */
export interface PresetInfo { name: string; label: string; category: PresetCategory; danger: PresetDanger; description: string; timeoutS: number }

export interface Kpis {
  online: number;
  total: number;
  earnedToday: number;
  avgEarnappUptimeMs: number;
  avgStbUptimeS: number;
  idle: number;
  sharedIpCount: number;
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
  linkMode: LinkMode;
  linkSsid: string | null;
  linkSince: number | null;
}

/** Informational notice (never an outage): a station on the backup Wi-Fi or on failover. */
export interface LinkWarning { name: string; kind: 'backup_wifi' | 'failover'; since: number; ssid: string | null; reason: string | null }

export interface AttentionItem {
  name: string;
  status: 'disconnected' | 'offline';
  cause?: Cause;
  since: number | null;
  durationMs: number | null;
  repair: { auto: boolean; state?: Outcome };
}

export interface Overview {
  ts: number;
  kpis: Kpis;
  stations: StationRow[];
  unmapped: number;
  attention: AttentionItem[];
  ipRanking: { ip: string; earned7d: number }[];
  sharedIps: { ip: string; stations: string[] }[];
  session: { status: 'valid' | 'expired' | 'error'; checkedAt: number | null };
  warnings: LinkWarning[];
  dayStart: number;
  dayStartLabel: string;
  lastEarnUpdate: number | null;
  withdrawals: { name: string; ts: number; before: number; after: number }[];
}

/** Result of one command on one station (server CmdResult minus the wire tag). */
export interface CmdResultView { exit_code: number; stdout: string; stderr: string; timed_out: boolean }

/** One NDJSON line of POST /api/commands. */
export interface CommandLine { station: string; result: CmdResultView | { error: string } }

export interface CommandSpec { kind: 'preset' | 'shell'; name?: string; script?: string }

export interface CommandBody { targets: string[]; spec: CommandSpec; timeoutS?: number; confirm?: number }

/** Messages pushed on the /live WebSocket. */
export type LiveMessage =
  | { type: 'overview'; data: Overview }
  | { type: 'status_change'; station: string; from: Status | null; to: Status; cause?: Cause; ts: number };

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

/** GET /api/settings. Secrets are never returned, only `*_set` booleans. */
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
