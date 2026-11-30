export const DEFAULT_TZ = 'Asia/Jakarta';

export function parseHHMM(s: string): { h: number; m: number } | null {
  const r = /^(\d{2}):(\d{2})$/.exec(s);
  if (!r) return null;
  const h = Number(r[1]), m = Number(r[2]);
  return h <= 23 && m <= 59 ? { h, m } : null;
}

export function isValidTz(tz: string): boolean {
  if (typeof tz !== 'string' || tz.trim() === '') return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
/** Cached formatter; an invalid tz silently falls back to the default zone so a bad setting never breaks a poll. */
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    const zone = isValidTz(tz) ? tz : DEFAULT_TZ;
    f = fmtCache.get(zone) ?? new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    fmtCache.set(zone, f);
    fmtCache.set(tz, f);
  }
  return f;
}

interface Local { y: number; mo: number; d: number; h: number; mi: number; s: number }
function localParts(ts: number, tz: string): Local {
  const o: Record<string, number> = {};
  for (const p of fmt(tz).formatToParts(new Date(ts))) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return { y: o.year!, mo: o.month!, d: o.day!, h: o.hour! % 24, mi: o.minute!, s: o.second! };
}

/** Minute-of-hour (0-59) of `ts` in the IANA timezone. */
export function minuteOfHourInTz(ts: number, tz: string): number {
  return localParts(ts, tz).mi;
}

/** Zone offset (local minus UTC, ms) at instant `ts`. */
function offsetMs(ts: number, tz: string): number {
  const l = localParts(ts, tz);
  return Date.UTC(l.y, l.mo - 1, l.d, l.h, l.mi, l.s) - Math.floor(ts / 1000) * 1000;
}

/** UTC instant of local wall time y-mo-d h:mi in tz (offset recomputed once to cross DST changes). */
function localToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const t1 = wall - offsetMs(wall, tz);
  return wall - offsetMs(t1, tz);
}

/** Latest day boundary (local `dayStart` HH:MM in `tz`) at or before `now`. */
export function dayStartTs(now: number, dayStart: string, tz: string): number {
  const hm = parseHHMM(dayStart) ?? { h: 7, m: 15 };
  const l = localParts(now, tz);
  let t = localToUtc(l.y, l.mo, l.d, hm.h, hm.m, tz);
  if (t > now) {
    const prev = new Date(Date.UTC(l.y, l.mo - 1, l.d - 1));
    t = localToUtc(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate(), hm.h, hm.m, tz);
  }
  return t;
}
