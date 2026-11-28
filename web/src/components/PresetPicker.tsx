import { dangerNote, groupPresets, presetLabel } from '../presets';
import type { PresetInfo } from '../types';

export function PresetPicker({ presets, value, onChange }: { presets: PresetInfo[]; value: string; onChange: (key: string) => void }) {
  const chosen = presets.find((p) => p.name === value);
  return (
    <>
      <select className="search" aria-label="Preset" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Pilih preset…</option>
        {groupPresets(presets).map((g) => (
          <optgroup key={g.category} label={g.category}>
            {g.items.map((p) => <option key={p.name} value={p.name}>{presetLabel(p)}</option>)}
          </optgroup>
        ))}
      </select>
      {chosen && <div className={`preset-desc ${chosen.danger}`} data-testid="preset-desc">{dangerNote(chosen) ?? chosen.description}</div>}
    </>
  );
}
