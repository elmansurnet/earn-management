import { fmtDuration } from '../format';
import type { LinkWarning } from '../types';

const KIND: Record<LinkWarning['kind'], string> = { backup_wifi: 'Wi-Fi backup', failover: 'Failover' };

/** Informational (blue/yellow) notice for stations online on a fallback path; not an outage. */
export function WarningStrip({ warnings, onSelect }: { warnings: LinkWarning[]; onSelect: (name: string) => void }) {
  if (warnings.length === 0) return null;
  const now = Date.now();
  return (
    <div className="warnstrip">
      <h4>Info jaringan ({warnings.length})</h4>
      {warnings.map((w) => (
        <div className="row" key={w.name} data-testid={`warn-${w.name}`}>
          <button className="who linkbtn" onClick={() => onSelect(w.name)}>{w.name}</button>
          <span className="why">
            {[KIND[w.kind], w.ssid, `sejak ${fmtDuration(Math.max(0, now - w.since) / 1000)} lalu`, w.reason].filter(Boolean).join(' · ')}
          </span>
        </div>
      ))}
    </div>
  );
}
