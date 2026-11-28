import { useState } from 'react';
import { groupPresets, presetLabel } from '../presets';
import type { PresetInfo } from '../types';

/** Presets with a dedicated button next to the menu. */
const DEDICATED = new Set(['restart_earnapp', 'reboot']);

export type BulkAction = { kind: 'preset'; name: string } | { kind: 'terminal' };

export function SelectionBar({ selected, presets, onClear, onAction }: {
  selected: string[]; presets: PresetInfo[]; onClear: () => void; onAction: (a: BulkAction) => void;
}) {
  const [open, setOpen] = useState(false);
  if (selected.length === 0) return null;
  return (
    <div className="selbar" data-testid="selection-bar">
      <span className="n">{selected.length} STB dipilih</span>
      <span className="mut names">{selected.slice(0, 4).join(', ')}{selected.length > 4 ? ` +${selected.length - 4}` : ''}</span>
      <span className="spacer" />
      <button className="btn pri" onClick={() => onAction({ kind: 'preset', name: 'restart_earnapp' })}>Restart EarnApp</button>
      <span className="menuwrap">
        <button className="btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>Perintah ▾</button>
        {open && (
          <div className="menu" role="menu">
            {groupPresets(presets.filter((p) => !DEDICATED.has(p.name))).map((g) => (
              <div key={g.category} role="group" aria-label={g.category}>
                <div className="mgroup" aria-hidden="true">{g.category}</div>
                {g.items.map((p) => (
                  <button key={p.name} role="menuitem" onClick={() => { setOpen(false); onAction({ kind: 'preset', name: p.name }); }}>
                    {presetLabel(p)}
                    {p.danger !== 'none' && <small className={`mdesc ${p.danger}`}>{p.description}</small>}
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}
      </span>
      <button className="btn" onClick={() => onAction({ kind: 'terminal' })}>Terminal</button>
      <button className="btn dng" onClick={() => onAction({ kind: 'preset', name: 'reboot' })}>Reboot</button>
      <button className="btn" onClick={onClear}>Batal</button>
    </div>
  );
}
