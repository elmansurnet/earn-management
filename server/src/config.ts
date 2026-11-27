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
  webDist: string | null;
}

const flag = (v: string | undefined) => v === '1' || v === 'true';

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
  const trustProxyHops = Number(env.TRUST_PROXY_HOPS ?? 1);
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 1 || trustProxyHops > 10) throw new Error('TRUST_PROXY_HOPS must be an integer from 1 to 10');
  return {
    passwordHash, trustProxyHops, totpSecret, appSecret,
    dbPath: env.DB_PATH ?? 'data/earnapp.db',
    port,
    host: env.HOST ?? '127.0.0.1',
    cookieSecure: flag(env.COOKIE_SECURE),
    trustProxy: flag(env.TRUST_PROXY),
    webDist: env.WEB_DIST ?? null,
  };
}
