export interface Config {
  passwordHash: string;
  totpSecret: string;
  appSecret: string;
  dbPath: string;
  port: number;
  host: string;
  cookieSecure: boolean;
  trustProxy: boolean;
  /** Number of trusted reverse-proxy hops in front of the server (used when trustProxy). */
  trustProxyHops: number;
  /** IPv4 CIDRs (normalized a.b.c.d/n) exempt from the global login-failure cap (not the per-IP one). */
  loginAllowlist: string[];
  webDist: string | null;
}

const flag = (v: string | undefined) => v === '1' || v === 'true';

function ipv4ToInt(ip: string): number | null {
  const p = ip.split('.');
  if (p.length !== 4 || !p.every((x) => /^\d{1,3}$/.test(x) && Number(x) <= 255)) return null;
  return p.reduce((a, x) => a * 256 + Number(x), 0);
}

/** 'a.b.c.d' or 'a.b.c.d/n' -> 'a.b.c.d/n', or null when invalid. */
export function normalizeCidr(c: string): string | null {
  const [ip, bits = '32', extra] = c.split('/');
  if (extra !== undefined || !/^\d{1,2}$/.test(bits) || Number(bits) > 32 || ipv4ToInt(ip!) === null) return null;
  return `${ip}/${Number(bits)}`;
}

/** Matcher for a list of IPv4 CIDRs; IPv4-mapped IPv6 ('::ffff:a.b.c.d') is accepted, other IPv6 never matches. */
export function cidrMatcher(cidrs: string[]): (ip: string) => boolean {
  const nets = cidrs.map((c) => {
    const [ip, bits] = c.split('/');
    const n = Number(bits ?? 32);
    const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
    const base = ipv4ToInt(ip!);
    if (base === null || !Number.isInteger(n) || n < 0 || n > 32) throw new Error(`invalid CIDR: ${c}`);
    return { base: (base & mask) >>> 0, mask };
  });
  return (raw) => {
    const v = ipv4ToInt(raw.startsWith('::ffff:') ? raw.slice(7) : raw);
    return v !== null && nets.some((x) => ((v & x.mask) >>> 0) === x.base);
  };
}

/** Reads the server config from the environment; throws a clear error when auth config is missing or invalid. */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const missing = ['ADMIN_PASSWORD_HASH', 'TOTP_SECRET', 'APP_SECRET'].filter((k) => !env[k]);
  if (missing.length) throw new Error(`missing required environment variable(s): ${missing.join(', ')}`);
  const passwordHash = env.ADMIN_PASSWORD_HASH!;
  if (!/^scrypt\$\d+\$\d+\$\d+\$[0-9a-f]+\$[0-9a-f]+$/i.test(passwordHash)) {
    throw new Error('ADMIN_PASSWORD_HASH must be a scrypt$N$r$p$salt$hash string (see hashPassword)');
  }
  const totpSecret = env.TOTP_SECRET!.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z2-7]+=*$/.test(totpSecret) || totpSecret.replace(/=+$/, '').length < 16) {
    throw new Error('TOTP_SECRET must be base32 (A-Z, 2-7) and at least 16 characters');
  }
  const appSecret = env.APP_SECRET!;
  if (appSecret.length < 16) throw new Error('APP_SECRET must be at least 16 characters');
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be a valid port number');
  const trustProxy = flag(env.TRUST_PROXY);
  const trustProxyHops = trustProxy ? Number(env.TRUST_PROXY_HOPS ?? 1) : 1;
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 1 || trustProxyHops > 10) throw new Error('TRUST_PROXY_HOPS must be an integer from 1 to 10');
  const loginAllowlist = (env.LOGIN_ALLOWLIST_CIDRS ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((c) => {
    const n = normalizeCidr(c);
    if (!n) throw new Error(`LOGIN_ALLOWLIST_CIDRS: invalid IPv4 CIDR '${c}'`);
    return n;
  });
  return {
    passwordHash, trustProxyHops, loginAllowlist, totpSecret, appSecret,
    dbPath: env.DB_PATH ?? 'data/earnapp.db',
    port,
    host: env.HOST ?? '127.0.0.1',
    cookieSecure: flag(env.COOKIE_SECURE),
    trustProxy,
    webDist: env.WEB_DIST ?? null,
  };
}
