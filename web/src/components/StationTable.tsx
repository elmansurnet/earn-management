import { useMemo, useState } from 'react';
import { Link } from './Link';
import { LinkBadge } from './LinkBadge';
import { CAUSE_LABEL, fmtDuration, fmtMoney, STATUS_LABEL } from '../format';
import type { StationRow, Status } from '../types';
import type { PickProps } from './StationGrid';

type Chip = 'all' | 'disconnected' | 'idle' | 'dup' | 'backup' | 'hot';
type Key = 'name' | 'status' | 'linkMode' | 'cpuPct' | 'tempC' | 'uptimeS' | 'earnappUptimeMs' | 'localIp' | 'publicIp' | 'earned24h';

const RANK: Record<Status, number> = { disconnected: 0, offline: 1, idle: 2, earning: 3 };
const PILL: Record<Status, string> = { earning: 'ok', idle: 'idle', disconnected: 'bad', offline: 'off' };
const HOT_C = 60;

const COLS: { key: Key; label: string }[] = [
  { key: 'name', label: 'STB' }, { key: 'status', label: 'Status' }, { key: 'linkMode', label: 'Jaringan' }, { key: 'cpuPct', label: 'CPU' }, { key: 'tempC', label: 'Suhu' },
  { key: 'uptimeS', label: 'Up STB' }, { key: 'earnappUptimeMs', label: 'Up EarnApp' }, { key: 'localIp', label: 'IP lokal' },
  { key: 'publicIp', label: 'IP publik' }, { key: 'earned24h', label: 'Earning 24j' },
];

function cmp(a: StationRow, b: StationRow, key: Key): number {
  if (key === 'status') return RANK[a.status] - RANK[b.status];
  const x = a[key];
  const y = b[key];
  if (x === y) return 0;
  if (x === null) return 1; // missing values last
  if (y === null) return -1;
  return typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
}

export function StationTable({ stations, selected, toggle, setMany }: PickProps) {
  const [chip, setChip] = useState<Chip>('all');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<{ key: Key; dir: 1 | -1 } | null>(null); // null = problems first

  const counts = useMemo(() => ({
    all: stations.length,
    disconnected: stations.filter((s) => s.status === 'disconnected').length,
    idle: stations.filter((s) => s.status === 'idle').length,
    dup: stations.filter((s) => s.sharedIp).length,
    backup: stations.filter((s) => s.linkMode === 'backup_wifi').length,
  }), [stations]);

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = stations.filter((s) => {
      if (chip === 'disconnected' && s.status !== 'disconnected') return false;
      if (chip === 'idle' && s.status !== 'idle') return false;
      if (chip === 'dup' && !s.sharedIp) return false;
      if (chip === 'backup' && s.linkMode !== 'backup_wifi') return false;
      if (chip === 'hot' && !((s.tempC ?? 0) > HOT_C)) return false;
      return !needle || [s.name, s.localIp, s.publicIp].some((v) => v?.toLowerCase().includes(needle));
    });
    return list.sort((a, b) => {
      const c = sort ? sort.dir * cmp(a, b, sort.key) : cmp(a, b, 'status');
      return c || a.name.localeCompare(b.name, undefined, { numeric: true });
    });
  }, [stations, chip, q, sort]);

  const allSel = rows.length > 0 && rows.every((r) => selected.has(r.name));
  const chips: [Chip, string][] = [['all', 'Semua'], ['disconnected', 'Putus'], ['idle', 'Idle'], ['dup', 'IP kembar'], ['backup', 'Wi-Fi backup'], ['hot', 'Suhu > 60°']];

  return (
    <div className="sec">
      <h3>Semua STB</h3>
      <div className="tools">
        {chips.map(([k, label]) => (
          <button key={k} className={`chip${chip === k ? ' on' : ''}`} aria-pressed={chip === k} onClick={() => setChip(k)}>
            {label}{k !== 'hot' ? ` ${counts[k]}` : ''}
          </button>
        ))}
        <input className="search" type="search" placeholder="Cari nama atau IP…" aria-label="Cari" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <table>
        <thead>
          <tr>
            <th><input type="checkbox" aria-label="Pilih semua" checked={allSel} onChange={() => {
              const shown = new Set(rows.map((r) => r.name));
              setMany(allSel ? [...selected].filter((n) => !shown.has(n)) : [...new Set([...selected, ...shown])]);
            }} /></th>
            {COLS.map((c) => (
              <th key={c.key} className="sortable" aria-sort={sort?.key === c.key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}
                onClick={() => setSort((s) => (s?.key === c.key ? { key: c.key, dir: s.dir === 1 ? -1 : 1 } : { key: c.key, dir: 1 }))}>
                {c.label}{sort?.key === c.key ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => {
            const sel = selected.has(s.name);
            const bad = s.status === 'disconnected';
            const off = s.status === 'offline';
            return (
              <tr key={s.name} data-testid={`row-${s.name}`} data-selected={String(sel)} className={`${bad ? 'bad ' : ''}${sel ? 'sel' : ''}`}>
                <td><input type="checkbox" aria-label={`Pilih ${s.name}`} checked={sel} onChange={() => toggle(s.name)} /></td>
                <td><Link to={`/stations/${encodeURIComponent(s.name)}`}><b>{s.name}</b></Link></td>
                <td><span className={`pill ${PILL[s.status]}`}>{STATUS_LABEL[s.status]}{s.cause && bad ? ` · ${CAUSE_LABEL[s.cause]}` : ''}</span>{s.maintenanceUntil ? <span className="pill idle" data-testid={`maint-${s.name}`} title={`Perawatan sampai ${new Date(s.maintenanceUntil).toLocaleTimeString('id-ID')}`}> Perawatan</span> : null}</td>
                <td data-testid={`link-${s.name}`}><LinkBadge mode={s.linkMode} ssid={s.linkSsid} /></td>
                <td className={off ? 'mut' : ''}>{s.cpuPct === null ? '—' : `${Math.round(s.cpuPct)}%`}</td>
                <td className={s.tempC === null ? 'mut' : s.tempC > 70 ? 'hot' : s.tempC > HOT_C ? 'warm' : ''}>{s.tempC === null ? '—' : `${Math.round(s.tempC)}°`}</td>
                <td className={s.uptimeS === null ? 'mut' : ''}>{fmtDuration(s.uptimeS)}</td>
                <td className={s.earnappUptimeMs === null ? 'mut' : ''}>{fmtDuration(s.earnappUptimeMs === null ? null : s.earnappUptimeMs / 1000)}</td>
                <td className="mut">{s.localIp ?? '—'}</td>
                <td>{s.publicIp ?? '—'}{s.sharedIp && <span className="tag">kembar</span>}</td>
                <td>{fmtMoney(s.earned24h, 3)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="foot"><span>Menampilkan {rows.length} dari {stations.length}{sort ? '' : ' · urut: status bermasalah dulu'}</span></div>
    </div>
  );
}
