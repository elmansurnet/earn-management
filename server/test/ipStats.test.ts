import { describe, it, expect } from 'vitest';
import { attributeEarnings, findSharedIps } from '../src/analytics/ipStats.js';

const H = 3600_000;
describe('attributeEarnings', () => {
  it('splits delta proportionally to time per IP', () => {
    const tl = new Map([['u1', [{ ip: 'A', from: 0, to: 30 * 60_000 }, { ip: 'B', from: 30 * 60_000, to: null }]]]);
    const r = attributeEarnings([{ uuid: 'u1', from: 0, to: H, delta: 0.1 }], tl);
    expect(r.get('A')).toBeCloseTo(0.05);
    expect(r.get('B')).toBeCloseTo(0.05);
  });
  it('ignores devices without timeline', () => {
    expect(attributeEarnings([{ uuid: 'u1', from: 0, to: H, delta: 0.1 }], new Map()).size).toBe(0);
  });
  it('ignores timeline entries outside the window and zero-length windows', () => {
    const tl = new Map([['u1', [{ ip: 'A', from: 2 * H, to: null }]]]);
    expect(attributeEarnings([{ uuid: 'u1', from: 0, to: H, delta: 0.1 }], tl).size).toBe(0);
    const tl2 = new Map([['u1', [{ ip: 'A', from: 0, to: null }]]]);
    expect(attributeEarnings([{ uuid: 'u1', from: 5, to: 5, delta: 0.1 }], tl2).size).toBe(0);
  });
});
describe('findSharedIps', () => {
  it('groups only IPs with >=2 stations; nulls ignored', () => {
    const m = findSharedIps([
      { station: 's1', ip: '1.1.1.1' }, { station: 's2', ip: '1.1.1.1' },
      { station: 's3', ip: null }, { station: 's4', ip: null }, { station: 's5', ip: '2.2.2.2' },
    ]);
    expect([...m.entries()]).toEqual([['1.1.1.1', ['s1', 's2']]]);
  });
});
