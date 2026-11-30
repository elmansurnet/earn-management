import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PRESETS, PRESET_LABELS, isPreset, presetDanger, presetTimeoutS } from '../src/commands/presets.js';

const NEW = [
  'restart_earnapp', 'earnapp_status', 'earnapp_log',
  'wifiid_status', 'wifiid_login', 'wifiid_resume', 'wifiid_renew_ip', 'wifiid_service_restart', 'wifiid_vouchers', 'wifiid_check_vouchers',
  'bk_diag', 'bk_primary', 'bk_switch',
  'net_check', 'wifi_qc', 'tailscale_status',
  'status', 'reboot', 'restart_tailscale', 'update_agent', 'agent_uninstall',
];

describe('presets', () => {
  it('has every preset of the addendum list, and the legacy keys', () => {
    const names = PRESETS.map((p) => p.name);
    for (const n of NEW) expect(names).toContain(n);
    expect(names.sort()).toEqual([...NEW].sort());
    for (const n of ['restart_earnapp', 'reboot', 'status', 'earnapp_log', 'update_agent', 'restart_tailscale']) expect(isPreset(n)).toBe(true);
  });
  it('danger levels', () => {
    expect(presetDanger('bk_switch')).toBe('high');
    expect(presetDanger('wifiid_check_vouchers')).toBe('caution');
    expect(presetTimeoutS('bk_switch')).toBe(150);
    expect(presetTimeoutS('wifiid_login')).toBe(200);
    expect(presetDanger('reboot')).toBe('high');
    expect(presetDanger('agent_uninstall')).toBe('high');
    expect(presetTimeoutS('agent_uninstall')).toBe(30);
    expect(PRESETS.find((p) => p.name === 'agent_uninstall')).toMatchObject({ label: 'Cabut agen dari STB', category: 'Sistem' });
    expect(presetDanger('restart_earnapp')).toBe('caution');
    expect(presetDanger('wifiid_renew_ip')).toBe('caution');
    expect(presetDanger('status')).toBe('none');
    expect(presetDanger('nope')).toBeNull();
    expect(presetDanger('toString')).toBeNull();
  });
  it('isPreset rejects prototype keys', () => {
    expect(isPreset('toString')).toBe(false);
    expect(isPreset('__proto__')).toBe(false);
    expect(isPreset(5)).toBe(false);
  });
  it('every preset has an Indonesian label, category, description and valid danger; PRESET_LABELS matches', () => {
    const cats = new Set(['EarnApp', 'WiFi.id', 'Wi-Fi backup', 'Jaringan', 'Sistem']);
    for (const p of PRESETS) {
      expect(p.label.length).toBeGreaterThan(2);
      expect(p.description.length).toBeGreaterThan(5);
      expect(cats.has(p.category)).toBe(true);
      expect(['none', 'caution', 'high']).toContain(p.danger);
      expect(PRESET_LABELS[p.name]).toBe(p.label);
    }
    expect(Object.keys(PRESET_LABELS).sort()).toEqual([...NEW].sort());
  });
});

describe('fix wave S1: preset timeouts match the Go agent table (drift test)', () => {
  it('every key in agent/internal/exec/presets.go has the same TimeoutS as the server PRESETS', () => {
    const go = readFileSync(fileURLToPath(new URL('../../agent/internal/exec/presets.go', import.meta.url)), 'utf8');
    const def = Number(/DefaultTimeoutS\s*=\s*(\d+)/.exec(go)?.[1]);
    expect(def).toBe(60);
    const table = go.slice(go.indexOf('var Presets = map[string]PresetDef{'));
    const parsed = new Map<string, number>();
    for (const m of table.matchAll(/^\s*"([a-z_]+)":\s*\{.*?TimeoutS:\s*(DefaultTimeoutS|\d+)/gm)) {
      parsed.set(m[1]!, m[2] === 'DefaultTimeoutS' ? def : Number(m[2]));
    }
    expect(parsed.size).toBeGreaterThanOrEqual(20);
    expect([...parsed.keys()].sort()).toEqual(PRESETS.map((p) => p.name).sort());
    for (const p of PRESETS) expect(p.timeoutS, p.name).toBe(parsed.get(p.name));
    expect(parsed.get('wifi_qc')).toBe(120);
    expect(parsed.get('wifiid_renew_ip')).toBe(300);
  });
});
