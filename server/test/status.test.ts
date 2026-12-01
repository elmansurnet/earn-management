import { describe, it, expect } from 'vitest';
import { deriveStatus } from '../src/status.js';

const now = 1_000_000_000;
const base = { now, lastSampleTs: now - 1000, earnappActive: true, dashUptimeMs: [5000, 4000], idle: false };

describe('deriveStatus', () => {
  it('offline when last sample is 61s old', () => {
    expect(deriveStatus({ ...base, lastSampleTs: now - 61000 })).toBe('offline');
  });
  it('offline when no sample ever', () => {
    expect(deriveStatus({ ...base, lastSampleTs: null })).toBe('offline');
  });
  it('offline has priority over idle', () => {
    expect(deriveStatus({ ...base, lastSampleTs: now - 61000, idle: true })).toBe('offline');
  });
  it('disconnected when earnapp inactive at 59s', () => {
    expect(deriveStatus({ ...base, lastSampleTs: now - 59000, earnappActive: false })).toBe('disconnected');
  });
  it('disconnected when dashboard uptime 0 twice', () => {
    expect(deriveStatus({ ...base, dashUptimeMs: [0, 0] })).toBe('disconnected');
  });
  it('disconnected has priority over idle', () => {
    expect(deriveStatus({ ...base, earnappActive: false, idle: true })).toBe('disconnected');
  });
  it('not disconnected when only latest is 0 of [0,5000]', () => {
    expect(deriveStatus({ ...base, dashUptimeMs: [0, 5000] })).not.toBe('disconnected');
  });
  it('idle when connected and idle', () => {
    expect(deriveStatus({ ...base, idle: true })).toBe('idle');
  });
  it('earning when connected and not idle', () => {
    expect(deriveStatus(base)).toBe('earning');
  });
});
