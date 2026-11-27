import { useState } from 'react';

export type BulkAction = { kind: 'preset'; name: string } | { kind: 'terminal' };

export function SelectionBar({ selected, presets, onClear, onAction }: {
  selected: string[]; presets: Record<string, string>; onClear: () => void; onAction: (a: BulkAction) => void;
}) {
  const [open, setOpen] = useState(false);
  if (selected.length === 0) return null;
  const extra = Object.entries(presets).filter(([k]) => k !== 'restart_earnapp' && k !== 'reboot');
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
            {extra.map(([k, label]) => (
              <button key={k} role="menuitem" onClick={() => { setOpen(false); onAction({ kind: 'preset', name: k }); }}>{label}</button>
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
