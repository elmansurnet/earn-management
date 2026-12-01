import { z } from 'zod';

export const EventKind = z.enum([
  'earnapp_restart', 'earnapp_stop', 'dns_fail', 'link_down', 'link_up',
  'tailscale_down', 'tailscale_up', 'oom', 'reboot', 'temp_high', 'ip_change',
]);
export type EventKind = z.infer<typeof EventKind>;
/** Events the SERVER writes itself (never accepted from agents): `link_mode` = "<from>→<to>" network mode change. */
export type ServerEventKind = EventKind | 'link_mode' | 'uuid_changed';

export const Hello = z.object({
  t: z.literal('hello'), station: z.string(), token: z.string(),
  earnapp_uuid: z.string().nullable(), agent_version: z.string(),
});
const str = z.string().max(256).nullable();
/** wifiid-stb state on the STB (null `wifiid` = /etc/wifiid-stb does not exist). `hold_until` = epoch ms. */
export const Link = z.object({
  iface: str, ssid: str, default_iface: str, default_metric: z.number().nullable(), tether: z.boolean(),
  wifiid: z.object({
    profile: str, primary_ssid: str, backup_ssid: str, stb_id: str,
    backup_active: z.boolean(), failover_active: z.boolean(), reason: z.string().max(1024).nullable(),
    hold_until: z.number().nullable(), paused: z.boolean(),
  }).nullable(),
});
export type Link = z.infer<typeof Link>;
/** Lenient: a malformed `link` is dropped (null), it never invalidates the sample or closes the connection. */
export function parseLink(raw: unknown): Link | null {
  const r = Link.safeParse(raw);
  return r.success ? r.data : null;
}

/**
 * Units: `ts` = epoch MILLISECONDS (Go: time.Now().UnixMilli()) of when the sample was taken, not
 * when it was (re)sent; `uptime_s` = STB uptime in seconds; `earnapp_since_s` = how long the
 * earnapp unit has been active, a DURATION in seconds (not a timestamp); `cpu_pct` 0-100;
 * `temp_c` degrees Celsius. The server keeps `ts` if within [now-7d, now+5min]; a ts that only
 * fits once multiplied by 1000 (Unix seconds) is converted and logged; anything else gets the
 * receive time.
 */
export const Sample = z.object({
  t: z.literal('sample'), ts: z.number(), cpu_pct: z.number(), temp_c: z.number().nullable(),
  uptime_s: z.number(), local_ip: z.string(), public_ip: z.string().nullable(),
  earnapp_active: z.boolean(), earnapp_since_s: z.number().nullable(),
  /** Optional network info (old agents omit it); validated separately with `parseLink`. */
  link: z.unknown().optional(),
});
/** `ts` = epoch MILLISECONDS of when the event happened (kept through the disk queue). */
export const AgentEvent = z.object({
  t: z.literal('event'), ts: z.number(), kind: EventKind, detail: z.string(),
});
/** `timeout_s` in seconds (the agent kills the process group when it expires). */
export const Cmd = z.object({
  t: z.literal('cmd'), id: z.string(), kind: z.enum(['preset', 'shell']),
  name: z.string().optional(), script: z.string().optional(), timeout_s: z.number(),
});
export const CmdResult = z.object({
  t: z.literal('cmd_result'), id: z.string(), exit_code: z.number(),
  stdout: z.string(), stderr: z.string(), timed_out: z.boolean(),
});
/**
 * Server -> agent, once, right after a hello authenticated with the shared ENROLL token: the
 * agent's own per-station token. The agent must persist it (mode 0600) and use it in every later
 * hello; the enroll token no longer authenticates this station. Close code 4401 = bad token
 * (back off, do not hot-loop), 4400 = invalid hello (e.g. station name), 4000 = replaced.
 */
export const Enrolled = z.object({ t: z.literal('enrolled'), token: z.string() });
export const PtyOpen = z.object({ t: z.literal('pty_open'), sid: z.string(), cols: z.number(), rows: z.number() });
export const PtyData = z.object({ t: z.literal('pty_data'), sid: z.string(), data: z.string() });
export const PtyResize = z.object({ t: z.literal('pty_resize'), sid: z.string(), cols: z.number(), rows: z.number() });
export const PtyClose = z.object({ t: z.literal('pty_close'), sid: z.string() });

export type Hello = z.infer<typeof Hello>;
export type Sample = z.infer<typeof Sample>;
export type AgentEvent = z.infer<typeof AgentEvent>;
export type Cmd = z.infer<typeof Cmd>;
export type Enrolled = z.infer<typeof Enrolled>;
export type CmdResult = z.infer<typeof CmdResult>;
export type PtyOpen = z.infer<typeof PtyOpen>;
export type PtyData = z.infer<typeof PtyData>;
export type PtyResize = z.infer<typeof PtyResize>;
export type PtyClose = z.infer<typeof PtyClose>;

/** Agent -> server: `earnapp showid` now reports a different uuid (EarnApp reinstalled). */
export const UuidUpdate = z.object({ t: z.literal('uuid'), earnapp_uuid: z.string().regex(/^sdk-node-[0-9A-Za-z]+$/) });
export type UuidUpdate = z.infer<typeof UuidUpdate>;

const AgentMessage = z.discriminatedUnion('t', [Hello, Sample, AgentEvent, CmdResult, PtyData, PtyClose, UuidUpdate]);
export type AgentMessage = z.infer<typeof AgentMessage>;

export function parseAgentMessage(raw: string): AgentMessage {
  return AgentMessage.parse(JSON.parse(raw));
}
