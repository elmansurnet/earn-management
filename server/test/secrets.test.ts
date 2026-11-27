import { describe, it, expect } from 'vitest';
import { encrypt, decrypt } from '../src/secrets.js';

describe('secrets', () => {
  it('round-trips', () => {
    expect(decrypt(encrypt('c', 'k'), 'k')).toBe('c');
  });
  it('throws on wrong key', () => {
    expect(() => decrypt(encrypt('c', 'k'), 'other')).toThrow();
  });
  it('produces different blobs for same input', () => {
    expect(encrypt('c', 'k')).not.toBe(encrypt('c', 'k'));
  });
  it('does not contain plaintext', () => {
    expect(Buffer.from(encrypt('secretvalue', 'k'), 'base64').toString('utf8')).not.toContain('secretvalue');
  });
});
