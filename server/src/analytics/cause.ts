import type { EventKind } from '../protocol.js';

export type Cause = 'reboot' | 'link_down' | 'dns_fail' | 'tailscale_down' | 'earnapp_stopped' | 'oom' | 'ip_changed' | 'temp_high' | 'unknown';
export type CauseEvent = { ts: number; kind: EventKind };

export const WINDOW_BEFORE_MS = 10 * 60_000;
export const WINDOW_AFTER_MS = 60_000;

/** Priority after reboot: [cause, supporting event kind]. */
const PRIORITY: [Cause, EventKind][] = [
  ['link_down', 'link_down'],
  ['dns_fail', 'dns_fail'],
  ['tailscale_down', 'tailscale_down'],
  ['oom', 'oom'],
  ['earnapp_stopped', 'earnapp_stop'],
  ['ip_changed', 'ip_change'],
  ['temp_high', 'temp_high'],
];

export function diagnose(events: CauseEvent[], uptimeResets: boolean, outageFrom: number): { cause: Cause; evidence: CauseEvent[] } {
  const inWin = events.filter((e) => e.ts >= outageFrom - WINDOW_BEFORE_MS && e.ts <= outageFrom + WINDOW_AFTER_MS);
  if (uptimeResets) return { cause: 'reboot', evidence: inWin.filter((e) => e.kind === 'reboot') };
  for (const [cause, kind] of PRIORITY) {
    const ev = inWin.filter((e) => e.kind === kind);
    if (ev.length) return { cause, evidence: ev };
  }
  return { cause: 'unknown', evidence: [] };
}
