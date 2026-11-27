export type IpSpan = { ip: string; from: number; to: number | null };
export type Delta = { uuid: string; from: number; to: number; delta: number };

/**
 * Allocate each device's earnings delta over [from,to] to IPs, proportional to the
 * time each IP was active within that window. Devices without timeline overlap are ignored.
 */
export function attributeEarnings(deltas: Delta[], ipTimeline: Map<string, IpSpan[]>): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of deltas) {
    const spans = ipTimeline.get(d.uuid);
    if (!spans || d.to <= d.from) continue;
    const overlaps: [string, number][] = [];
    let total = 0;
    for (const s of spans) {
      if (!s.ip) continue;
      const o = Math.min(d.to, s.to ?? Infinity) - Math.max(d.from, s.from);
      if (o > 0) { overlaps.push([s.ip, o]); total += o; }
    }
    if (total <= 0) continue;
    for (const [ip, o] of overlaps) out.set(ip, (out.get(ip) ?? 0) + (d.delta * o) / total);
  }
  return out;
}

/** IPs used by two or more stations. Null IPs are never shared. */
export function findSharedIps(current: { station: string; ip: string | null }[]): Map<string, string[]> {
  const by = new Map<string, string[]>();
  for (const { station, ip } of current) {
    if (!ip) continue;
    const l = by.get(ip) ?? [];
    if (!l.includes(station)) l.push(station);
    by.set(ip, l);
  }
  for (const [ip, l] of by) if (l.length < 2) by.delete(ip);
  return by;
}
