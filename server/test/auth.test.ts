import { describe, it, expect } from 'vitest';
import { authenticator } from 'otplib';
import { hashPassword, verifyPassword } from '../src/auth/password.js';
import { verifyTotp, generateTotpSecret, totpUri, totpMatchStep, TotpReplayGuard } from '../src/auth/totp.js';
import { SessionStore } from '../src/auth/session.js';
import { LoginLimiter } from '../src/auth/limiter.js';

describe('password', () => {
  it('accepts right and rejects wrong password', async () => {
    const h = await hashPassword('s3cret');
    expect(await verifyPassword('s3cret', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
  });
  it('hashing twice yields different strings', async () => {
    expect(await hashPassword('x')).not.toBe(await hashPassword('x'));
  });
  it('malformed hashes return false without throwing', async () => {
    for (const bad of ['', 'garbage', 'scrypt$1$2', 'scrypt$x$8$1$aa$bb', 'md5$16384$8$1$aa$bb', 'scrypt$16384$8$1$zz$zz', 'scrypt$0$0$0$aa$bb']) {
      expect(await verifyPassword('x', bad)).toBe(false);
    }
  });
});

describe('totp', () => {
  const secret = generateTotpSecret();
  const T = 1_700_000_000_000;
  const at = (ms: number) => authenticator.clone({ epoch: ms }).generate(secret);
  it('accepts current and ±1 step', () => {
    expect(verifyTotp(secret, at(T), T)).toBe(true);
    expect(verifyTotp(secret, at(T - 30_000), T)).toBe(true);
    expect(verifyTotp(secret, at(T + 30_000), T)).toBe(true);
  });
  it('rejects step -2 and +2', () => {
    expect(verifyTotp(secret, at(T - 60_000), T)).toBe(false);
    expect(verifyTotp(secret, at(T + 60_000), T)).toBe(false);
  });
  it('rejects malformed codes', () => {
    const good = at(T);
    for (const c of ['', 'abcdef', '12345', good + '0', ' ' + good, '12 345']) {
      expect(verifyTotp(secret, c, T)).toBe(false);
    }
  });
  it('uri contains issuer and account', () => {
    const u = totpUri(secret, 'owner', 'EarnApp');
    expect(u.startsWith('otpauth://totp/')).toBe(true);
    expect(u).toContain('issuer=EarnApp');
  });
});

describe('SessionStore', () => {
  const H12 = 12 * 3600_000;
  it('expires absolutely at 12h', () => {
    let t = 1000;
    const s = new SessionStore(() => t);
    const { id, csrf } = s.create();
    expect(s.get(id)).toEqual({ csrf });
    t = 1000 + H12 - 1;
    expect(s.get(id)).toEqual({ csrf });
    expect(s.get(id)).not.toBeNull(); // reads do not extend
    t = 1000 + H12;
    expect(s.get(id)).toBeNull();
  });
  it('destroy and unknown id', () => {
    const s = new SessionStore(() => 0);
    const { id } = s.create();
    s.destroy(id);
    expect(s.get(id)).toBeNull();
    expect(s.get('nope')).toBeNull();
  });
  it('ids are 64 hex, unique, csrf differs from id', () => {
    const s = new SessionStore(() => 0);
    const ids = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const c = s.create();
      expect(c.id).toMatch(/^[0-9a-f]{64}$/);
      expect(c.csrf).not.toBe(c.id);
      ids.add(c.id);
    }
    expect(ids.size).toBe(1000);
  });
  it('purgeExpired removes only expired', () => {
    let t = 0;
    const s = new SessionStore(() => t);
    const a = s.create();
    t = H12 - 10;
    const b = s.create();
    t = H12 + 5;
    s.purgeExpired();
    expect(s.size()).toBe(1);
    expect(s.get(b.id)).not.toBeNull();
    expect(s.get(a.id)).toBeNull();
  });
});

describe('LoginLimiter', () => {
  const W = 15 * 60_000;
  it('5 pass, 6th rejected, passes after 15 min', () => {
    let t = 0;
    const l = new LoginLimiter(5, W, () => t);
    for (let i = 0; i < 5; i++) expect(l.attempt('1.1.1.1')).toBe(true);
    expect(l.attempt('1.1.1.1')).toBe(false);
    t = W - 1;
    expect(l.attempt('1.1.1.1')).toBe(false);
    t = W;
    expect(l.attempt('1.1.1.1')).toBe(true);
  });
  it('ips independent; reset clears', () => {
    const l = new LoginLimiter(5, W, () => 0);
    for (let i = 0; i < 6; i++) l.attempt('a');
    expect(l.attempt('b')).toBe(true);
    l.reset('a');
    expect(l.attempt('a')).toBe(true);
  });
  it('evicts stale entries', () => {
    let t = 0;
    const l = new LoginLimiter(5, W, () => t);
    for (let i = 0; i < 100; i++) l.attempt('ip' + i);
    t = W + 1;
    l.attempt('fresh');
    expect(l.size()).toBe(1);
  });
});

describe('csrfMatches', () => {
  it('true only for the session csrf; false for wrong, empty, unknown or expired', () => {
    let t = 0;
    const s = new SessionStore(() => t);
    const { id, csrf } = s.create();
    expect(s.csrfMatches(id, csrf)).toBe(true);
    expect(s.csrfMatches(id, csrf.slice(0, -1) + (csrf.endsWith('0') ? '1' : '0'))).toBe(false);
    expect(s.csrfMatches(id, csrf.slice(1))).toBe(false);
    expect(s.csrfMatches(id, '')).toBe(false);
    expect(s.csrfMatches(id, undefined)).toBe(false);
    expect(s.csrfMatches('nope', csrf)).toBe(false);
    t = 12 * 3600_000;
    expect(s.csrfMatches(id, csrf)).toBe(false);
  });
});

describe('totpMatchStep + replay guard', () => {
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const T = 1_700_000_000_000;
  const step = Math.floor(T / 30_000);
  const at = (ms: number) => authenticator.clone({ epoch: ms }).generate(secret);
  it('returns the matched step for current and +-1, null otherwise', () => {
    expect(totpMatchStep(secret, at(T), T)).toBe(step);
    expect(totpMatchStep(secret, at(T - 30_000), T)).toBe(step - 1);
    expect(totpMatchStep(secret, at(T + 30_000), T)).toBe(step + 1);
    expect(totpMatchStep(secret, at(T + 60_000), T)).toBeNull();
    expect(totpMatchStep(secret, 'abcdef', T)).toBeNull();
    expect(totpMatchStep('', at(T), T)).toBeNull();
  });
  it('guard rejects a step <= the last accepted one', () => {
    let last: number | null = null;
    const g = new TotpReplayGuard(() => last, (s) => { last = s; });
    expect(g.accept(100)).toBe(true);
    expect(g.accept(100)).toBe(false);
    expect(g.accept(99)).toBe(false);
    expect(g.accept(101)).toBe(true);
    expect(last).toBe(101);
  });
});
