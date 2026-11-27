import { describe, it, expect } from 'vitest';
import { deriveLinkMode } from '../src/analytics/linkMode.js';
import type { Link } from '../src/protocol.js';

const wifiid = (o: Partial<NonNullable<Link['wifiid']>> = {}): NonNullable<Link['wifiid']> => ({
  profile: 'default', primary_ssid: 'PRIMARY', backup_ssid: 'BACKUP', stb_id: 'x',
  backup_active: false, failover_active: false, reason: null, hold_until: null, paused: false, ...o,
});
const link = (o: Partial<Link> = {}): Link => ({
  iface: 'wlan0', ssid: 'PRIMARY', default_iface: 'wlan0', default_metric: 100, tether: false, wifiid: wifiid(), ...o,
});

describe('deriveLinkMode', () => {
  it('backup_active flag -> backup_wifi', () => {
    expect(deriveLinkMode(link({ wifiid: wifiid({ backup_active: true }) }))).toBe('backup_wifi');
  });
  it('ssid == backup_ssid and != primary_ssid -> backup_wifi even without the flag', () => {
    expect(deriveLinkMode(link({ ssid: 'BACKUP' }))).toBe('backup_wifi');
  });
  it('ssid == primary == backup -> primary', () => {
    expect(deriveLinkMode(link({ ssid: 'SAME', wifiid: wifiid({ primary_ssid: 'SAME', backup_ssid: 'SAME' }) }))).toBe('primary');
  });
  it('failover_active -> failover (unless backup_wifi)', () => {
    expect(deriveLinkMode(link({ wifiid: wifiid({ failover_active: true }) }))).toBe('failover');
    expect(deriveLinkMode(link({ wifiid: wifiid({ failover_active: true, backup_active: true }) }))).toBe('backup_wifi');
  });
  it('tether -> tether; priority backup_wifi > failover > tether', () => {
    expect(deriveLinkMode(link({ tether: true, default_iface: 'usb0', wifiid: null }))).toBe('tether');
    expect(deriveLinkMode(link({ tether: true, wifiid: wifiid({ failover_active: true }) }))).toBe('failover');
    expect(deriveLinkMode(link({ tether: true, wifiid: wifiid({ failover_active: true, backup_active: true }) }))).toBe('backup_wifi');
  });
  it('eth0 without ssid -> wired; en* too; but not when tether', () => {
    expect(deriveLinkMode(link({ ssid: null, default_iface: 'eth0', iface: 'eth0', wifiid: null }))).toBe('wired');
    expect(deriveLinkMode(link({ ssid: null, default_iface: 'enx0011', wifiid: null }))).toBe('wired');
    expect(deriveLinkMode(link({ ssid: null, default_iface: 'enx0011', tether: true, wifiid: null }))).toBe('tether');
  });
  it('ssid without wifiid -> primary; only default_iface wlan0 -> primary', () => {
    expect(deriveLinkMode(link({ wifiid: null }))).toBe('primary');
    expect(deriveLinkMode(link({ ssid: null, wifiid: null }))).toBe('primary');
  });
  it('null / undefined / empty -> unknown', () => {
    expect(deriveLinkMode(null)).toBe('unknown');
    expect(deriveLinkMode(undefined)).toBe('unknown');
    expect(deriveLinkMode(link({ ssid: null, default_iface: null, iface: null, wifiid: null }))).toBe('unknown');
  });
});
