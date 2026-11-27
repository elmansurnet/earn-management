import { CAUSE_LABEL, fmtDuration } from '../format';
import type { AttentionItem } from '../types';

function why(i: AttentionItem): string {
  const parts = [`${i.status === 'offline' ? 'Offline' : 'Putus EarnApp'}${i.durationMs !== null ? ' ' + fmtDuration(i.durationMs / 1000) : ''}`];
  if (i.cause) parts.push(`dugaan: ${CAUSE_LABEL[i.cause]}`);
  parts.push(i.repair.auto ? `perbaikan otomatis aktif${i.repair.state ? ` (${i.repair.state})` : ''}` : 'otomatis dimatikan');
  return parts.join(' · ');
}

export function AttentionStrip({ items, onRepair }: { items: AttentionItem[]; onRepair: (name: string) => void }) {
  if (items.length === 0) return null;
  return (
    <div className="attn">
      <h4>Perlu perhatian ({items.length})</h4>
      {items.map((i) => (
        <div className="row" key={i.name}>
          <span className="who">{i.name}</span>
          <span className="why">{why(i)}</span>
          <button className="btn pri" onClick={() => onRepair(i.name)}>Perbaiki sekarang</button>
        </div>
      ))}
    </div>
  );
}
