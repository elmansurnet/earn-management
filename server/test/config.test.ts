import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';

const ok = {
  ADMIN_PASSWORD_HASH: 'scrypt$16384$8$1$aa$bb',
  TOTP_SECRET: 'JBSWY3DPEHPK3PXP',
  APP_SECRET: 'x'.repeat(32),
};

describe('loadConfig', () => {
  it('parses required and optional values with defaults', () => {
    const c = loadConfig(ok);
    expect(c.passwordHash).toBe(ok.ADMIN_PASSWORD_HASH);
    expect(c.totpSecret).toBe(ok.TOTP_SECRET);
    expect(c.port).toBe(3000);
    expect(c.host).toBe('127.0.0.1');
    expect(c.cookieSecure).toBe(false);
    expect(c.trustProxy).toBe(false);
    const d = loadConfig({ ...ok, PORT: '8080', COOKIE_SECURE: '1', TRUST_PROXY: '1', DB_PATH: '/tmp/x.db' });
    expect(d).toMatchObject({ port: 8080, cookieSecure: true, trustProxy: true, dbPath: '/tmp/x.db' });
  });
  it('refuses to start when auth config is missing, naming the variable', () => {
    for (const k of Object.keys(ok) as (keyof typeof ok)[]) {
      const env: Record<string, string> = { ...ok };
      delete env[k];
      expect(() => loadConfig(env)).toThrow(new RegExp(k));
    }
  });
  it('rejects a short or non-base32 TOTP secret', () => {
    expect(() => loadConfig({ ...ok, TOTP_SECRET: 'JBSWY3DPEHPK3PX' })).toThrow(/TOTP_SECRET/);
    expect(() => loadConfig({ ...ok, TOTP_SECRET: 'JBSWY3DPEHPK3PX1' })).toThrow(/TOTP_SECRET/);
    expect(loadConfig({ ...ok, TOTP_SECRET: 'jbsw y3dp ehpk 3pxp' }).totpSecret).toBe('JBSWY3DPEHPK3PXP');
  });
  it('rejects a short APP_SECRET and a malformed password hash', () => {
    expect(() => loadConfig({ ...ok, APP_SECRET: 'short' })).toThrow(/APP_SECRET/);
    expect(() => loadConfig({ ...ok, ADMIN_PASSWORD_HASH: 'plain' })).toThrow(/ADMIN_PASSWORD_HASH/);
  });
});

describe('loadConfig: proxy hops', () => {
  it('TRUST_PROXY_HOPS defaults to 1 and must be a positive integer', () => {
    expect(loadConfig({ ...ok, TRUST_PROXY: '1' }).trustProxyHops).toBe(1);
    expect(loadConfig({ ...ok, TRUST_PROXY: '1', TRUST_PROXY_HOPS: '2' }).trustProxyHops).toBe(2);
    expect(() => loadConfig({ ...ok, TRUST_PROXY: '1', TRUST_PROXY_HOPS: '0' })).toThrow(/TRUST_PROXY_HOPS/);
  });
});

describe('loadConfig: fix round 2', () => {
  it('TRUST_PROXY_HOPS is only validated when TRUST_PROXY is on', () => {
    expect(() => loadConfig({ ...ok, TRUST_PROXY_HOPS: 'garbage' })).not.toThrow();
    expect(() => loadConfig({ ...ok, TRUST_PROXY: '1', TRUST_PROXY_HOPS: 'garbage' })).toThrow(/TRUST_PROXY_HOPS/);
  });
  it('LOGIN_ALLOWLIST_CIDRS parses IPv4 CIDRs (default empty) and rejects garbage', () => {
    expect(loadConfig(ok).loginAllowlist).toEqual([]);
    expect(loadConfig({ ...ok, LOGIN_ALLOWLIST_CIDRS: '100.64.0.0/10, 192.168.1.5' }).loginAllowlist).toEqual(['100.64.0.0/10', '192.168.1.5/32']);
    for (const bad of ['10.0.0.0/33', '300.1.1.1/8', 'abc', '10.0.0/8']) {
      expect(() => loadConfig({ ...ok, LOGIN_ALLOWLIST_CIDRS: bad }), bad).toThrow(/LOGIN_ALLOWLIST_CIDRS/);
    }
  });
});
