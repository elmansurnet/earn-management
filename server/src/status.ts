export type Status = 'earning' | 'idle' | 'disconnected' | 'offline';

export interface StatusInput {
  now: number;
  lastSampleTs: number | null;
  earnappActive: boolean;
  /** last 2 dashboard polls, newest first */
  dashUptimeMs: number[];
  /** N consecutive hourly checkpoints without an earned_total increase (earnings.isIdle). */
  idle: boolean;
}

export const OFFLINE_AFTER_MS = 60_000;

export function deriveStatus(i: StatusInput): Status {
  if (i.lastSampleTs === null || i.now - i.lastSampleTs >= OFFLINE_AFTER_MS) return 'offline';
  const dashZero = i.dashUptimeMs.length >= 2 && i.dashUptimeMs[0] === 0 && i.dashUptimeMs[1] === 0;
  if (!i.earnappActive || dashZero) return 'disconnected';
  if (i.idle) return 'idle';
  return 'earning';
}
