import { useEffect, useState } from 'react';
import { ApiError, getPresets, repair, streamCommands } from '../api';
import { AttentionStrip } from '../components/AttentionStrip';
import { ConfirmBulk } from '../components/ConfirmBulk';
import { IpCards } from '../components/IpCards';
import { KpiRow } from '../components/KpiRow';
import { WarningStrip } from '../components/WarningStrip';
import { SelectionBar, type BulkAction } from '../components/SelectionBar';
import { StationGrid } from '../components/StationGrid';
import { StationTable } from '../components/StationTable';
import { navigate } from '../router';
import { useSelection } from '../selection';
import { useOverview } from '../store';
import { dangerNote, isHigh } from '../presets';
import { fmtHHMM, fmtMoney, fmtTime } from '../format';
import type { CommandLine, PresetInfo } from '../types';

function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

const lineText = (l: CommandLine): string =>
  'error' in l.result ? `error: ${l.result.error}`
    : `exit ${l.result.exit_code}${l.result.timed_out ? ' (timeout)' : ''}${l.result.stdout ? ' · ' + l.result.stdout.trim().slice(0, 200) : ''}`;

export function Overview() {
  const { overview, live } = useOverview();
  const sel = useSelection();
  const now = useNow(5000);
  const [presets, setPresets] = useState<PresetInfo[]>([]);
  const [pending, setPending] = useState<{ names: string[]; action: BulkAction } | null>(null);
  const [results, setResults] = useState<CommandLine[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  // Drop selected names that no longer exist, so they can never be sent as targets.
  const known = overview?.stations;
  const { selected, setMany } = sel;
  useEffect(() => {
    if (!known) return;
    const names = new Set(known.map((s) => s.name));
    const kept = [...selected].filter((n) => names.has(n));
    if (kept.length !== selected.size) setMany(kept);
  }, [known, selected, setMany]);

  useEffect(() => { getPresets().then((r) => setPresets(r.presets)).catch(() => {}); }, []);

  const run = async (names: string[], action: BulkAction) => {
    if (action.kind === 'terminal') {
      navigate(`/commands?stations=${encodeURIComponent(names.join(','))}`);
      return;
    }
    setResults([]); setNotice(null);
    try {
      for await (const line of streamCommands({
        targets: names, spec: { kind: 'preset', name: action.name }, ...(names.length > 1 || isHigh(presets, action.name) ? { confirm: names.length } : {}),
      })) setResults((r) => [...r, line]);
    } catch (e) {
      setNotice(e instanceof ApiError ? (e.status === 409 ? 'Konfirmasi tidak cocok dengan jumlah STB; perintah tidak dijalankan' : e.message) : 'Gagal menjalankan perintah');
    }
  };

  const request = (action: BulkAction) => {
    const names = [...sel.selected];
    if (action.kind === 'preset' && (names.length > 1 || isHigh(presets, action.name))) setPending({ names, action });
    else void run(names, action);
  };

  const doRepair = async (name: string) => {
    setNotice(null);
    try { await repair([name]); setNotice(`Perbaikan dimulai untuk ${name}`); } catch (e) { setNotice(e instanceof ApiError ? e.message : 'Gagal memulai perbaikan'); }
  };

  if (!overview) return <div className="ea"><div className="mut">Memuat data…</div></div>;

  const sessionLabel = { valid: 'Sesi EarnApp valid', expired: 'Sesi EarnApp kedaluwarsa', error: 'Sesi EarnApp bermasalah' }[overview.session.status];
  const ago = Math.max(0, Math.round((now - overview.ts) / 1000));

  return (
    <div className="ea">
      <div className="top">
        <div className="brand">EarnApp Management <small>{overview.stations.length} STB</small></div>
        <div className="meta">
          <span><span className={`dot${overview.session.status === 'valid' ? '' : overview.session.status === 'error' ? ' warn' : ' err'}`} />{sessionLabel}</span>
          <span>Data diperbarui {ago} dtk lalu</span>
          {overview.lastEarnUpdate !== null && <span>Update terakhir {fmtHHMM(overview.lastEarnUpdate)}</span>}
        </div>
      </div>
      {!live && <div className="banner">Koneksi langsung terputus; data diperbarui tiap 15 detik.</div>}
      {overview.session.status !== 'valid' && <div className="banner">Sesi EarnApp tidak valid: data earning mungkin tidak terbarui.</div>}
      <KpiRow kpis={overview.kpis} stations={overview.stations} dayStartLabel={overview.dayStartLabel} />
      <AttentionStrip items={overview.attention} onRepair={doRepair} />
      {overview.withdrawals.length > 0 && (
        <div className="sec">
          <h3>Withdraw terdeteksi</h3>
          {overview.withdrawals.map((w) => (
            <div key={`${w.name}-${w.ts}`} className="mut">{w.name}: {fmtMoney(w.before)} → {fmtMoney(w.after)} ({fmtTime(w.ts)})</div>
          ))}
        </div>
      )}
      <WarningStrip warnings={overview.warnings} onSelect={(n) => sel.setMany([n])} />
      {notice && <div className="banner">{notice}</div>}
      <StationGrid stations={overview.stations} selected={sel.selected} toggle={sel.toggle} setMany={sel.setMany} />
      <IpCards ipRanking={overview.ipRanking} sharedIps={overview.sharedIps} limit={10} />
      {results.length > 0 && (
        <div className="sec results">{results.map((l) => (
          <div key={l.station} className={'error' in l.result || l.result.exit_code !== 0 ? 'err' : 'ok'}>{l.station}: {lineText(l)}</div>
        ))}</div>
      )}
      <SelectionBar selected={[...sel.selected]} presets={presets} onClear={sel.clear} onAction={request} />
      <StationTable stations={overview.stations} selected={sel.selected} toggle={sel.toggle} setMany={sel.setMany} />
      {pending && (
        <ConfirmBulk count={pending.names.length} warning={pending.action.kind === 'preset' ? dangerNote(presets.find((p) => p.name === (pending.action as { name: string }).name)) : null} onCancel={() => setPending(null)}
          onConfirm={() => { const p = pending; setPending(null); void run(p.names, p.action); }} />
      )}
    </div>
  );
}
