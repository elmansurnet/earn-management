import type { PresetCategory, PresetDanger, PresetInfo } from './types';

/** Fixed display order of the preset categories. */
export const CATEGORY_ORDER: PresetCategory[] = ['EarnApp', 'WiFi.id', 'Wi-Fi backup', 'Jaringan', 'Sistem'];

/** Text markers (never color-only). */
export const DANGER_MARK: Record<PresetDanger, string> = { none: '', caution: '⚠', high: '⛔' };

/** Known categories in fixed order; categories from a newer server follow, alphabetically (never dropped). */
export function groupPresets(presets: PresetInfo[]): { category: string; items: PresetInfo[] }[] {
  const known: string[] = CATEGORY_ORDER;
  const extra = [...new Set(presets.map((p) => p.category as string).filter((c) => !known.includes(c)))].sort();
  return [...known, ...extra]
    .map((category) => ({ category, items: presets.filter((p) => p.category === category) }))
    .filter((g) => g.items.length > 0);
}

export const presetLabel = (p: PresetInfo): string => (p.danger === 'none' ? p.label : `${DANGER_MARK[p.danger]} ${p.label}`);

/** `high` presets always need the typed confirmation (also for one target). `reboot` is high even before the list loads. */
export function isHigh(presets: PresetInfo[], name: string): boolean {
  const p = presets.find((x) => x.name === name);
  return p ? p.danger === 'high' : name === 'reboot';
}

/** Short warning text shown before a caution/high preset is sent; null for harmless presets. */
export function dangerNote(p: PresetInfo | undefined): string | null {
  if (!p || p.danger === 'none') return null;
  return p.danger === 'high' ? `Berisiko tinggi. Konfirmasi ketik wajib. ${p.description}` : `Hati-hati: ${p.description}`;
}
