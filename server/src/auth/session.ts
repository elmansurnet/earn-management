import { randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_TTL_MS = 12 * 3600_000;

/** In-memory sessions; absolute 12h expiry from creation (not sliding). */
export class SessionStore {
  private sessions = new Map<string, { csrf: string; expires: number }>();
  constructor(private now: () => number = Date.now) {}

  create(): { id: string; csrf: string } {
    const id = randomBytes(32).toString('hex');
    const csrf = randomBytes(32).toString('hex');
    this.sessions.set(id, { csrf, expires: this.now() + SESSION_TTL_MS });
    return { id, csrf };
  }

  get(id: string): { csrf: string } | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (this.now() >= s.expires) {
      this.sessions.delete(id);
      return null;
    }
    return { csrf: s.csrf };
  }

  /** Timing-safe comparison of a request's CSRF token with the session's. */
  csrfMatches(id: string, token: string | undefined): boolean {
    const s = this.get(id);
    if (!s || typeof token !== 'string' || token.length === 0) return false;
    const a = Buffer.from(s.csrf), b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  destroy(id: string): void {
    this.sessions.delete(id);
  }

  purgeExpired(): void {
    const t = this.now();
    for (const [id, s] of this.sessions) if (t >= s.expires) this.sessions.delete(id);
  }

  size(): number {
    return this.sessions.size;
  }
}
