/**
 * Fixed-window limiter per IP: the window starts at the first attempt; up to
 * `max` attempts pass inside it; once `windowMs` has elapsed since the window
 * start the counter restarts. Stale entries are evicted so memory stays bounded.
 */
export class LoginLimiter {
  private hits = new Map<string, { start: number; count: number }>();
  constructor(
    private max = 5,
    private windowMs = 900_000,
    private now: () => number = Date.now,
  ) {}

  attempt(ip: string): boolean {
    const t = this.now();
    this.evict(t);
    const e = this.hits.get(ip);
    if (!e) {
      this.hits.set(ip, { start: t, count: 1 });
      return true;
    }
    if (e.count >= this.max) return false;
    e.count++;
    return true;
  }

  /** True while `ip` has used up its attempts in the current window (does not count an attempt). */
  blocked(ip: string): boolean {
    const t = this.now();
    this.evict(t);
    const e = this.hits.get(ip);
    return !!e && e.count >= this.max;
  }

  reset(ip: string): void {
    this.hits.delete(ip);
  }

  size(): number {
    return this.hits.size;
  }

  private evict(t: number): void {
    for (const [ip, e] of this.hits) if (t - e.start >= this.windowMs) this.hits.delete(ip);
  }
}
