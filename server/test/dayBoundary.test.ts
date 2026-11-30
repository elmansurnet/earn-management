import { describe, it, expect } from 'vitest';
import { parseHHMM, isValidTz, minuteOfHourInTz, dayStartTs } from '../src/analytics/dayBoundary.js';

describe('dayBoundary', () => {
  it('dayStartTs before the boundary is yesterday 07:15 WIB', () => {
    expect(dayStartTs(Date.UTC(2026, 10, 30, 23, 30), '07:15', 'Asia/Jakarta')).toBe(Date.UTC(2026, 10, 30, 0, 15));
  });
  it('dayStartTs after the boundary is today 07:15 WIB', () => {
    expect(dayStartTs(Date.UTC(2026, 11, 1, 1, 0), '07:15', 'Asia/Jakarta')).toBe(Date.UTC(2026, 11, 1, 0, 15));
  });
  it('exactly on the boundary belongs to the new day', () => {
    expect(dayStartTs(Date.UTC(2026, 11, 1, 0, 15), '07:15', 'Asia/Jakarta')).toBe(Date.UTC(2026, 11, 1, 0, 15));
  });
  it('handles zones with 30 min offset and DST zones', () => {
    expect(dayStartTs(Date.UTC(2026, 11, 1, 2, 0), '07:15', 'Asia/Kolkata')).toBe(Date.UTC(2026, 11, 1, 1, 45));
    // New York winter UTC-5: 07:15 local = 12:15 UTC; summer UTC-4: 11:15 UTC
    expect(dayStartTs(Date.UTC(2026, 11, 1, 13, 0), '07:15', 'America/New_York')).toBe(Date.UTC(2026, 11, 1, 12, 15));
    expect(dayStartTs(Date.UTC(2026, 6, 1, 13, 0), '07:15', 'America/New_York')).toBe(Date.UTC(2026, 6, 1, 11, 15));
  });
  it('isValidTz / parseHHMM', () => {
    expect(isValidTz('Asia/Jakarta')).toBe(true);
    expect(isValidTz('Mars/X')).toBe(false);
    expect(isValidTz('')).toBe(false);
    expect(parseHHMM('07:15')).toEqual({ h: 7, m: 15 });
    expect(parseHHMM('7:5')).toBeNull();
    expect(parseHHMM('24:00')).toBeNull();
    expect(parseHHMM('12:60')).toBeNull();
  });
  it('minuteOfHourInTz respects 30 min offsets and falls back on invalid tz', () => {
    expect(minuteOfHourInTz(Date.UTC(2026, 10, 27, 3, 25), 'Asia/Kolkata')).toBe(55);
    expect(minuteOfHourInTz(Date.UTC(2026, 10, 27, 3, 25), 'Asia/Jakarta')).toBe(25);
    expect(minuteOfHourInTz(Date.UTC(2026, 10, 27, 3, 25), 'Not/AZone')).toBe(25);
  });
});
