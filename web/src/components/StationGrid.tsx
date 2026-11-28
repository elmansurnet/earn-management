import { useEffect, useRef, useState } from 'react';
import { CAUSE_LABEL, fmtDuration, STATUS_LABEL, tileLabel } from '../format';
import type { StationRow, Status } from '../types';

const CLS: Record<Status, string> = { earning: 'ok', idle: 'idle', disconnected: 'bad', offline: 'off' };

export interface PickProps {
  stations: StationRow[];
  selected: Set<string>;
  toggle: (name: string) => void;
  setMany: (names: string[]) => void;
}

const STATUS_A11Y: Record<Status, string> = { earning: 'earning', idle: 'idle', disconnected: 'putus EarnApp', offline: 'offline' };
const LINK_A11Y: Partial<Record<StationRow['linkMode'], string>> = { backup_wifi: 'Wi-Fi backup', failover: 'failover', tether: 'tethering USB' };
const tileText = (s: StationRow): string => {
  const link = LINK_A11Y[s.linkMode];
  return `${s.name}, ${STATUS_A11Y[s.status]}${s.sharedIp ? ', IP kembar' : ''}${link ? `, ${link}${s.linkSsid ? ` (${s.linkSsid})` : ''}` : ''}`;
};

export function StationGrid({ stations, selected, toggle, setMany }: PickProps) {
  const sorted = [...stations].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const [hover, setHover] = useState<string | null>(null);
  const anchor = useRef<number | null>(null);
  const dragged = useRef(false);

  useEffect(() => {
    const end = () => { anchor.current = null; };
    window.addEventListener('mouseup', end);
    return () => window.removeEventListener('mouseup', end);
  }, []);

  const down = (i: number) => { anchor.current = i; dragged.current = false; };
  const enter = (i: number, name: string) => {
    setHover(name);
    const a = anchor.current;
    if (a === null || a === i) return;
    dragged.current = true;
    const [lo, hi] = a < i ? [a, i] : [i, a];
    setMany(sorted.slice(lo, hi + 1).map((s) => s.name));
  };
  const click = (name: string) => {
    if (dragged.current) { dragged.current = false; return; } // the click that ends a drag
    toggle(name);
  };

  return (
    <div className="sec">
      <h3>Peta STB
        <span className="legend">
          <span><i style={{ background: 'var(--ok)' }} />Earning</span><span><i style={{ background: 'var(--idle)' }} />Idle</span>
          <span><i style={{ background: 'var(--bad)' }} />Putus EarnApp</span><span><i style={{ background: 'var(--off)' }} />Offline</span>
          <span><i style={{ background: 'var(--dup)' }} />IP kembar</span>
          <span><i className="lg-bk" />Wi-Fi backup</span>
        </span>
      </h3>
      <div className="grid" onMouseLeave={() => setHover(null)}>
        {sorted.map((s, i) => (
          <div key={s.name} role="button" tabIndex={0} aria-label={tileText(s)} title={tileText(s)} aria-pressed={selected.has(s.name)}
            className={`t ${CLS[s.status]}${selected.has(s.name) ? ' sel' : ''}`}
            data-testid={`tile-${s.name}`} data-status={s.status} data-link={s.linkMode} data-dup={String(s.sharedIp)} data-selected={String(selected.has(s.name))}
            onMouseDown={() => down(i)} onMouseEnter={() => enter(i, s.name)} onClick={() => click(s.name)}
            onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggle(s.name); } }}>
            {tileLabel(s.name)}
            {hover === s.name && (
              <div className="tip">
                <b>{s.name}</b> · {STATUS_LABEL[s.status]}<br />
                CPU {s.cpuPct ?? '—'}% · {s.tempC ?? '—'}° · Up STB {fmtDuration(s.uptimeS)}<br />
                IP {s.publicIp ?? '—'}{s.cause && <><br />Dugaan: {CAUSE_LABEL[s.cause]}</>}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
