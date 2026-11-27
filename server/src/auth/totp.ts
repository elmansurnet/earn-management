import { authenticator } from 'otplib';
import { timingSafeEqual } from 'node:crypto';

export function generateTotpSecret(): string {
  return authenticator.generateSecret();
}

export function totpUri(secret: string, account: string, issuer: string): string {
  return authenticator.keyuri(account, issuer, secret);
}

/** RFC 6238 SHA1/30s/6 digits, +-1 step. `nowMs` injectable for tests. */
export function verifyTotp(secret: string, code: string, nowMs: number = Date.now()): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  try {
    return authenticator.clone({ epoch: nowMs, window: 1 }).check(code, secret);
  } catch {
    return false;
  }
}

const STEP_MS = 30_000;

/**
 * Like verifyTotp but returns the matched 30 s time step (current or +-1), or null.
 * Production callers omit `nowMs`; it exists for tests only.
 */
export function totpMatchStep(secret: string, code: string, nowMs: number = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const step = Math.floor(nowMs / STEP_MS);
  try {
    const want = Buffer.from(code);
    let found: number | null = null;
    for (const s of [step - 1, step, step + 1]) {
      const got = Buffer.from(authenticator.clone({ epoch: s * STEP_MS, window: 0 }).generate(secret));
      if (got.length === want.length && timingSafeEqual(got, want)) found = s;
    }
    return found;
  } catch {
    return null;
  }
}

/** Rejects a TOTP whose time step is not newer than the last accepted one (prevents code replay). */
export class TotpReplayGuard {
  constructor(private load: () => number | null, private save: (step: number) => void) {}

  accept(step: number): boolean {
    const last = this.load();
    if (last !== null && step <= last) return false;
    this.save(step);
    return true;
  }
}
