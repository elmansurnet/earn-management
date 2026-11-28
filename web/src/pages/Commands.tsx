import { useEffect, useMemo, useState } from 'react';
import { ApiError, getAudit, getCommand, getCommands, getPresets, streamCommands } from '../api';
import { ConfirmBulk } from '../components/ConfirmBulk';
import { PresetPicker } from '../components/PresetPicker';
import { TerminalView } from '../components/TerminalView';
import { fmtTime } from '../format';
import { dangerNote, isHigh } from '../presets';
import { useRoute } from '../router';
import { useOverview } from '../store';
import type { AuditEntry, CommandBody, CommandDetail, CommandLine, CommandSummary, PresetInfo } from '../types';

const AUDIT_PAGE = 50;
const HISTORY_PAGE = 20;
const DEFAULT_TIMEOUT_S = 30;
/** Server cap (MAX_TIMEOUT_S); longer jobs belong in a detached script. */
const MAX_TIMEOUT_S = 600;

type Kind = 'ok' | 'err' | 'timeout';
function classify(l: CommandLine): Kind {
  if ('error' in l.result) return 'err';
  if (l.result.timed_out) return 'timeout';
  return l.result.exit_code === 0 ? 'ok' : 'err';
}
function summary(l: CommandLine): string {
  if ('error' in l.result) return `galat: ${l.result.error}`;
  if (l.result.timed_out) return 'timeout';
  return l.result.exit_code === 0 ? 'sukses' : `exit ${l.result.exit_code}`;
}

function Result({ line }: { line: CommandLine }) {
  const kind = classify(line);
  const r = line.result;
  const out = 'error' in r ? '' : [r.stdout, r.stderr].filter(Boolean).join('\n--- stderr ---\n');
  return (
    <div className={`res ${kind}`} data-testid={`result-${line.station}`}>
      <b>{line.station}</b> · {summary(line)}
      {out && <details><summary>Keluaran</summary><pre>{out}</pre></details>}
    </div>
  );
}

const auditDetail = (d: unknown): string => {
  if (d === null || d === undefined) return '';
  const s = typeof d === 'string' ? d : JSON.stringify(d);
  return s.length > 200 ? `${s.slice(0, 200)}…` : s;
};

function resultText(r: CommandDetail['results'][number]): string {
  if (r.error) return `galat: ${r.error}`;
  if (r.timedOut) return 'timeout';
  return r.exitCode === 0 ? 'sukses' : `exit ${r.exitCode}`;
}

/** Command history (spec 6.8): every command, which STB, result; persisted server-side. */
function History() {
  const [rows, setRows] = useState<CommandSummary[]>([]);
  const [open, setOpen] = useState<Record<string, CommandDetail | 'loading' | 'error'>>({});
  useEffect(() => { getCommands(HISTORY_PAGE).then(setRows).catch(() => {}); }, []);
  const toggle = (id: string) => {
    if (open[id]) { setOpen((o) => { const x = { ...o }; delete x[id]; return x; }); return; }
    setOpen((o) => ({ ...o, [id]: 'loading' }));
    getCommand(id).then((d) => setOpen((o) => ({ ...o, [id]: d }))).catch(() => setOpen((o) => ({ ...o, [id]: 'error' })));
  };
  return (
    <div className="sec">
      <h3>Riwayat perintah</h3>
      {rows.length === 0 && <div className="mut">Belum ada perintah.</div>}
      {rows.length > 0 && (
        <table><thead><tr><th>Waktu</th><th>Sumber</th><th>Perintah</th><th>STB</th><th>Gagal/selesai</th><th></th></tr></thead><tbody>
          {rows.map((c) => {
            const d = open[c.id];
            return [
              <tr key={c.id} data-testid={`cmd-${c.id}`}>
                <td>{fmtTime(c.ts)}</td><td>{c.source ?? '—'}</td><td className="mut">{c.kind}: {c.body ?? ''}</td>
                <td>{c.targets.length <= 3 ? c.targets.join(', ') : `${c.targets.length} STB`}</td>
                <td>{c.failed}/{c.done}</td>
                <td><button className="btn" aria-expanded={!!d} onClick={() => toggle(c.id)}>Hasil</button></td>
              </tr>,
              d && (
                <tr key={`${c.id}-d`}><td colSpan={6}>
                  {d === 'loading' && <span className="mut">Memuat…</span>}
                  {d === 'error' && <span className="mut">Gagal memuat hasil</span>}
                  {typeof d === 'object' && d.results.length === 0 && <span className="mut">Belum ada hasil.</span>}
                  {typeof d === 'object' && d.results.map((r) => (
                    <div key={r.station} className={`res ${r.error || r.timedOut || r.exitCode !== 0 ? 'err' : 'ok'}`} data-testid={`cmdres-${c.id}-${r.station}`}>
                      <b>{r.station}</b> · {resultText(r)}
                      {(r.stdout || r.stderr) && <details><summary>Keluaran{r.truncated ? ' (dipotong)' : ''}</summary><pre>{[r.stdout, r.stderr].filter(Boolean).join('\n--- stderr ---\n')}</pre></details>}
                    </div>
                  ))}
                </td></tr>
              ),
            ];
          })}
        </tbody></table>
      )}
    </div>
  );
}

export function Commands() {
  const { overview } = useOverview();
  const route = useRoute();
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set((route.query.get('stations') ?? '').split(',').map((s) => s.trim()).filter(Boolean)),
  );
  const [q, setQ] = useState('');
  const [presets, setPresets] = useState<PresetInfo[]>([]);
  const [mode, setMode] = useState<'preset' | 'shell'>('preset');
  const [preset, setPreset] = useState('');
  const [script, setScript] = useState('');
  const [timeoutS, setTimeoutS] = useState(String(DEFAULT_TIMEOUT_S));
  const [pending, setPending] = useState<CommandBody | null>(null);
  const [results, setResults] = useState<CommandLine[]>([]);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [more, setMore] = useState(false);

  useEffect(() => { getPresets().then((r) => setPresets(r.presets)).catch(() => {}); }, []);
  useEffect(() => {
    getAudit(AUDIT_PAGE, undefined).then((rows) => { setAudit(rows); setMore(rows.length >= AUDIT_PAGE); }).catch(() => {});
  }, []);
  const loadMore = () => {
    const last = audit[audit.length - 1];
    if (!last) return;
    getAudit(AUDIT_PAGE, last.id).then((rows) => { setAudit((a) => [...a, ...rows]); setMore(rows.length >= AUDIT_PAGE); }).catch(() => {});
  };

  const all = useMemo(() => (overview?.stations ?? []).map((s) => s.name), [overview]);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return all.filter((n) => !needle || n.toLowerCase().includes(needle));
  }, [all, q]);
  // Only names that exist are ever sent.
  const targets = useMemo(() => all.filter((n) => selected.has(n)), [all, selected]);

  const toggle = (n: string) => setSelected((s) => { const x = new Set(s); if (x.has(n)) x.delete(n); else x.add(n); return x; });
  const allShownSelected = shown.length > 0 && shown.every((n) => selected.has(n));
  const toggleAll = () => setSelected((s) => {
    const x = new Set(s);
    for (const n of shown) { if (allShownSelected) x.delete(n); else x.add(n); }
    return x;
  });

  const timeoutNum = Number(timeoutS);
  const timeoutOk = Number.isInteger(timeoutNum) && timeoutNum >= 1 && timeoutNum <= MAX_TIMEOUT_S;
  const canRun = !running && targets.length > 0 && timeoutOk && (mode === 'preset' ? preset !== '' : script.trim() !== '');

  const run = async (body: CommandBody) => {
    setResults([]); setNotice(null); setRunning(true);
    try {
      for await (const line of streamCommands(body)) setResults((r) => [...r, line]);
    } catch (e) {
      setNotice(e instanceof ApiError ? (e.status === 409 ? 'Konfirmasi tidak cocok dengan jumlah STB; perintah tidak dijalankan' : e.message) : 'Gagal menjalankan perintah');
    } finally { setRunning(false); }
  };

  const request = () => {
    const high = mode === 'preset' && isHigh(presets, preset);
    const body: CommandBody = {
      targets,
      spec: mode === 'preset' ? { kind: 'preset', name: preset } : { kind: 'shell', script: script.trim() },
      timeoutS: timeoutNum,
      ...(targets.length > 1 || high ? { confirm: targets.length } : {}),
    };
    if (targets.length > 1 || high) setPending(body); // snapshot; nothing is sent until the count is typed
    else void run(body);
  };

  const interactive = mode === 'shell' && targets.length === 1;

  return (
    <div className="ea">
      <div className="top"><div className="brand">Perintah &amp; Terminal <small>{targets.length} STB dipilih</small></div></div>
      <div className="split">
        <div className="sec">
          <h3>STB target</h3>
          <div className="tools">
            <input className="search" type="search" aria-label="Cari STB" placeholder="Cari nama…" value={q} onChange={(e) => setQ(e.target.value)} />
            <label><input type="checkbox" aria-label="Pilih semua" checked={allShownSelected} onChange={toggleAll} /> pilih semua</label>
          </div>
          <div className="pick">
            {shown.map((n) => (
              <label key={n}><input type="checkbox" aria-label={`Pilih ${n}`} checked={selected.has(n)} onChange={() => toggle(n)} /> {n}</label>
            ))}
            {shown.length === 0 && <div className="mut">Tidak ada STB.</div>}
          </div>
        </div>
        <div className="sec">
          <h3>Perintah</h3>
          <div className="radio-row">
            <label><input type="radio" name="mode" checked={mode === 'preset'} onChange={() => setMode('preset')} /> Pakai preset</label>
            <label><input type="radio" name="mode" checked={mode === 'shell'} onChange={() => setMode('shell')} /> Shell bebas</label>
          </div>
          {mode === 'preset' && <div className="field"><PresetPicker presets={presets} value={preset} onChange={setPreset} /></div>}
          {mode === 'shell' && targets.length === 0 && <div className="mut">Pilih minimal satu STB.</div>}
          {mode === 'shell' && targets.length > 1 && (
            <div className="field"><input className="search" aria-label="Perintah" placeholder="mis. uptime" value={script} onChange={(e) => setScript(e.target.value)} /></div>
          )}
          {!interactive && (
            <div className="acts-row">
              <label className="mut">Timeout (dtk) <input className="search" style={{ width: 80, flex: 'none' }} type="number" min={1} max={MAX_TIMEOUT_S} aria-label="Timeout" value={timeoutS} onChange={(e) => setTimeoutS(e.target.value)} /></label>
              <button className="btn pri" disabled={!canRun} onClick={request}>Jalankan</button>
            </div>
          )}
          {mode === 'shell' && targets.length === 1 && <div className="mut">Terminal interaktif ke {targets[0]}.</div>}
        </div>
      </div>
      {interactive && <div className="sec"><h3>Terminal {targets[0]}</h3><TerminalView key={targets[0]} url={`/terminal/${encodeURIComponent(targets[0]!)}`} /></div>}
      {notice && <div className="banner">{notice}</div>}
      {results.length > 0 && <div className="sec"><h3>Hasil</h3>{results.map((l) => <Result key={l.station} line={l} />)}</div>}
      <History />
      <div className="sec">
        <h3>Log audit</h3>
        {audit.length === 0 && <div className="mut">Belum ada catatan.</div>}
        {audit.length > 0 && (
          <table><thead><tr><th>Waktu</th><th>Aksi</th><th>Detail</th></tr></thead><tbody>
            {audit.map((a) => <tr key={a.id}><td>{fmtTime(a.ts)}</td><td>{a.action}</td><td className="mut">{auditDetail(a.detail)}</td></tr>)}
          </tbody></table>
        )}
        {more && <div className="acts-row"><button className="btn" onClick={loadMore}>Muat lebih banyak</button></div>}
      </div>
      {pending && (
        <ConfirmBulk count={pending.targets.length} warning={pending.spec.kind === 'preset' ? dangerNote(presets.find((p) => p.name === pending.spec.name)) : null} onCancel={() => setPending(null)}
          onConfirm={() => { const p = pending; setPending(null); void run(p); }} />
      )}
    </div>
  );
}
