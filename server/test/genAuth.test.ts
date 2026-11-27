import { describe, it, expect } from 'vitest';
import { generateAuth } from '../src/cli/gen-auth.js';
import { loadConfig } from '../src/config.js';
import { verifyPassword } from '../src/auth/password.js';

describe('gen-auth', () => {
  it('produces a hash and TOTP secret accepted by loadConfig', async () => {
    const g = await generateAuth('correct horse battery');
    expect(await verifyPassword('correct horse battery', g.passwordHash)).toBe(true);
    expect(g.otpauthUri).toMatch(/^otpauth:\/\/totp\/.+secret=/);
    const cfg = loadConfig({ ADMIN_PASSWORD_HASH: g.passwordHash, TOTP_SECRET: g.totpSecret, APP_SECRET: 'x'.repeat(32) });
    expect(cfg.totpSecret).toBe(g.totpSecret);
  });
  it('rejects short passwords', async () => {
    await expect(generateAuth('short')).rejects.toThrow(/12/);
  });
});
