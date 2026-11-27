import { describe, it, expect } from 'vitest';
import { diagnose } from '../src/analytics/cause.js';

const M = 60_000;
const T = 1_000_000_000;
const ev = (kind: any, off: number) => ({ ts: T + off, kind });

describe('diagnose', () => {
  it('reboot wins when uptime reset', () => {
    expect(diagnose([ev('dns_fail', -M)], true, T).cause).toBe('reboot');
  });
  it('reboot evidence uses reboot events if present, else empty', () => {
    expect(diagnose([ev('reboot', -M), ev('dns_fail', -M)], true, T).evidence).toEqual([ev('reboot', -M)]);
    expect(diagnose([], true, T)).toEqual({ cause: 'reboot', evidence: [] });
  });
  it('dns_fail beats ip_change', () => {
    const r = diagnose([ev('dns_fail', -2 * M), ev('ip_change', -M)], false, T);
    expect(r.cause).toBe('dns_fail');
    expect(r.evidence).toEqual([ev('dns_fail', -2 * M)]);
  });
  it('oom beats earnapp_stop', () => {
    expect(diagnose([ev('oom', -M), ev('earnapp_stop', -M)], false, T).cause).toBe('oom');
  });
  it('follows full priority order', () => {
    const order: [any, string][] = [['link_down', 'link_down'], ['dns_fail', 'dns_fail'], ['tailscale_down', 'tailscale_down'],
      ['oom', 'oom'], ['earnapp_stop', 'earnapp_stopped'], ['ip_change', 'ip_changed'], ['temp_high', 'temp_high']];
    for (let i = 0; i < order.length; i++) {
      const evs = order.slice(i).map(([k]) => ev(k, -M));
      expect(diagnose(evs, false, T).cause).toBe(order[i][1]);
    }
  });
  it('ignores events outside window', () => {
    expect(diagnose([ev('dns_fail', -11 * M)], false, T)).toEqual({ cause: 'unknown', evidence: [] });
    expect(diagnose([ev('dns_fail', 2 * M)], false, T).cause).toBe('unknown');
  });
  it('window edges are inclusive', () => {
    expect(diagnose([ev('dns_fail', -10 * M)], false, T).cause).toBe('dns_fail');
    expect(diagnose([ev('dns_fail', M)], false, T).cause).toBe('dns_fail');
  });
  it('empty -> unknown', () => {
    expect(diagnose([], false, T)).toEqual({ cause: 'unknown', evidence: [] });
  });
  it('non-causal events (link_up) -> unknown', () => {
    expect(diagnose([ev('link_up', -M)], false, T).cause).toBe('unknown');
  });
});
