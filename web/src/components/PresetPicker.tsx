export function PresetPicker({ presets, value, onChange }: { presets: Record<string, string>; value: string; onChange: (key: string) => void }) {
  return (
    <select className="search" aria-label="Preset" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Pilih preset…</option>
      {Object.entries(presets).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
    </select>
  );
}
