import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

const SALT = 'earnapp-management/secrets/v1';

function deriveKey(key: string): Buffer {
  return scryptSync(key, SALT, 32);
}

/** AES-256-GCM. Blob (base64) = iv(12) | tag(16) | ciphertext. */
export function encrypt(plain: string, key: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', deriveKey(key), iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export function decrypt(blob: string, key: string): string {
  const buf = Buffer.from(blob, 'base64');
  if (buf.length < 28) throw new Error('invalid blob');
  const d = createDecipheriv('aes-256-gcm', deriveKey(key), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}
