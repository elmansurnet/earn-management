/**
 * COPY of the API shapes in server/src/api/types.ts (importing the server file would drag server
 * code and its dependencies into the web type-check). types.test.ts fails when the field names drift.
 * Timestamps are epoch milliseconds.
 */
export type Status = 'earning' | 'idle' | 'disconnected' | 'offline';
export type Cause = 'reboot' | 'link_down' | 'dns_fail' | 'tailscale_down' | 'earnapp_stopped' | 'oom' | 'ip_changed' | 'temp_high' | 'unknown';
export type Outcome = 'started' | 'held' | 'skipped' | 'exhausted';

export interface Kpis {
  online: number;
  total: number;
  earnedToday: number;
  avgEarnappUptimeMs: number;
  avgStbUptimeS: number;
  idle: number;
  sharedIpCount: number;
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
  group?: string;
}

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
