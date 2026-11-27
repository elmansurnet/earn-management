import { authenticator } from 'otplib';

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
