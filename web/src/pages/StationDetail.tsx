import { useCallback, useEffect, useState } from 'react';
import { ApiError, endMaintenance, getPresets, getStation, reenroll, repair, startMaintenance, streamCommands } from '../api';
import { Sparkline } from '../components/Sparkline';
import { TerminalView } from '../components/TerminalView';
import { ConfirmBulk } from '../components/ConfirmBulk';
import { LinkBadge } from '../components/LinkBadge';
import { CAUSE_LABEL, fmtDuration, fmtTime, LINK_LABEL, STATUS_LABEL } from '../format';
import { dangerNote } from '../presets';
import type { PresetInfo, StationDetail as Detail, Status } from '../types';

const PILL: Record<Status, string> = { earning: 'ok', idle: 'idle', disconnected: 'bad', offline: 'off' };

const MAINT_MINUTES = [15, 30, 60, 120, 240, 480, 720];

const range =(xs: number[], unit: string) => (xs.length ? `${Math.round(Math.min(...xs))}–${Math.round(Math.max(...xs))}${unit}` : '—');

export function StationDetail({ name }: { name: string }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [term, setTerm] = useState<'none' | 'station' | 'breakglass'>('none');
  const [rebootOpen, setRebootOpen] = useState(false);
  const [presets, setPresets] = useState<PresetInfo[]>([]);
  const [repairArmed, setRepairArmed] = useState(false);
  const [reenrollArmed, setReenrollArmed] = useState(false);
  const [minutes, setMinutes] = useState('60');

  const load = useCallback(() => {
    getStation(name).then((x) => { setD(x); setError(null); }).catch((e) => {
      if (e instanceof ApiError && e.status === 404) setError('STB tidak ditemukan');
      else if (!(e instanceof ApiError && e.status === 401)) setError('Gagal memuat data STB');
    });
  }, [name]);
  useEffect(() => { getPresets().then((r) => setPresets(r.presets)).catch(() => {}); }, []);
  useEffect(() => { load(); const t = setInterval(load, 30_000); return () => clearInterval(t); }, [load]);

  const runPreset = async (preset: 'restart_earnapp' | 'reboot') => {
    setNotice(null);
    try {
      let last = '';
      for await (const l of streamCommands({ targets: [name], spec: { kind: 'preset', name: preset }, ...(preset === 'reboot' ? { confirm: 1 } : {}) })) {
        last = 'error' in l.result ? `Gagal: ${l.result.error}` : l.result.timed_out ? 'Timeout' : l.result.exit_code === 0 ? 'Berhasil' : `Selesai dengan exit ${l.result.exit_code}`;
      }
      setNotice(last || 'Perintah dikirim');
    } catch (e) { setNotice(e instanceof ApiError ? e.message : 'Gagal menjalankan perintah'); }
  };

  const doRepair = async () => {
    setNotice(null);
    try { await repair([name]); setNotice(`Perbaikan dimulai untuk ${name}`); } catch (e) { setNotice(e instanceof ApiError ? e.message : 'Gagal memulai perbaikan'); }
  };

  // The ladder may reboot after 5 min; on a healthy STB that needs an explicit second click.
  const isBad = d?.station.status === 'disconnected' || d?.station.status === 'offline';
  const clickRepair = () => {
    if (!isBad && !repairArmed) { setRepairArmed(true); return; }
    setRepairArmed(false);
    void doRepair();
  };

  const clickReenroll = async () => {
    if (!reenrollArmed) { setReenrollArmed(true); return; }
    setReenrollArmed(false);
    setNotice(null);
    try { await reenroll(name); setNotice(`Enroll ulang diizinkan untuk ${name}: pasang ulang agent dengan enroll token`); } catch (e) { setNotice(e instanceof ApiError ? e.message : 'Gagal mengizinkan enroll ulang'); }
  };

  const toggleMaintenance = async () => {
    setNotice(null);
    try {
      if (d?.station.maintenanceUntil) { await endMaintenance(name); setNotice(`Perawatan ${name} diakhiri`); }
      else { await startMaintenance(name, Number(minutes)); setNotice(`Mode perawatan aktif untuk ${name} (${minutes} menit)`); }
      load();
    } catch (e) { setNotice(e instanceof ApiError ? e.message : 'Gagal mengubah mode perawatan'); }
  };

  if (error) return <div className="ea"><div className="banner">{error}</div></div>;
  if (!d) return <div className="ea"><div className="mut">Memuat data…</div></div>;

  const s = d.station;
  const restartNote = dangerNote(presets.find((p) => p.name === 'restart_earnapp'));
  const cpu = d.samples.flatMap((p) => (p.cpuPct === null ? [] : [p.cpuPct]));
  const temp = d.samples.flatMap((p) => (p.tempC === null ? [] : [p.tempC]));
  const now = Date.now();
  const enc = encodeURIComponent(name);

  return (
    <div className="ea">
      <div className="top">
        <div className="brand">{s.name} <small>{s.localIp ?? '—'} · {s.publicIp ?? '—'}</small></div>
        <div className="meta"><span className={`pill ${PILL[s.status]}`}>{STATUS_LABEL[s.status]}{s.cause ? ` · ${CAUSE_LABEL[s.cause]}` : ''}</span></div>
      </div>
      {notice && <div className="banner">{notice}</div>}
      {s.maintenanceUntil && <div className="banner" data-testid="maint-notice">Perawatan sampai {fmtTime(s.maintenanceUntil)}: alert Telegram dan perbaikan otomatis dijeda.</div>}
      <div className="acts-row">
        <button className="btn pri" onClick={clickRepair} onBlur={() => setRepairArmed(false)}>{repairArmed ? 'Klik lagi: STB sehat, tetap perbaiki?' : 'Perbaiki sekarang'}</button>
        <button className="btn" onClick={() => void runPreset('restart_earnapp')}>Restart EarnApp</button>
        <button className="btn dng" onClick={() => setRebootOpen(true)}>Reboot</button>
        <button className="btn" onClick={() => setTerm((t) => (t === 'station' ? 'none' : 'station'))}>Terminal</button>
        <button className="btn dng" onClick={() => setTerm((t) => (t === 'breakglass' ? 'none' : 'breakglass'))}>SSH darurat</button>
        {s.maintenanceUntil
          ? <button className="btn" onClick={() => void toggleMaintenance()}>Akhiri perawatan</button>
          : (
            <>
              <button className="btn" onClick={() => void toggleMaintenance()}>Perawatan</button>
              <select aria-label="Menit perawatan" value={minutes} onChange={(e) => setMinutes(e.target.value)}>
                {MAINT_MINUTES.map((m) => <option key={m} value={m}>{m} menit</option>)}
              </select>
            </>
          )}
        <button className="btn" onClick={() => void clickReenroll()} onBlur={() => setReenrollArmed(false)}>{reenrollArmed ? 'Klik lagi untuk izinkan enroll ulang' : 'Izinkan enroll ulang'}</button>
      </div>
      {restartNote && <div className="preset-desc caution" data-testid="restart-warning">{restartNote}</div>}
      {term !== 'none' && (
        <div className="sec">
          <h3>{term === 'station' ? 'Terminal' : 'SSH darurat (Tailscale)'}</h3>
          <TerminalView key={term} url={term === 'station' ? `/terminal/${enc}` : `/breakglass/${enc}`} />
        </div>
      )}
      <div className="sec" data-testid="link-section">
        <h3>Jaringan</h3>
        <div className="ip"><span className="mut">Mode</span><b style={{ width: 'auto' }}>{s.linkMode === 'primary' ? 'Utama' : (LINK_LABEL[s.linkMode] ?? (s.linkMode || '-'))}</b>
          {s.linkMode === 'unknown' && <span className="mut">data link belum ada atau lebih dari 5 menit</span>}</div>
        <div className="ip"><span className="mut">SSID aktif</span><b style={{ width: 'auto' }}>{s.linkSsid ?? '—'}</b></div>
        <div className="ip" data-testid="ssid-primary"><span className="mut">SSID utama</span><span>{d.primarySsid ?? '-'}</span></div>
        <div className="ip" data-testid="ssid-backup"><span className="mut">SSID backup</span><span>{d.backupSsid ?? '-'}</span></div>
        {s.linkSince !== null && <div className="ip"><span className="mut">Sejak</span><span>{fmtTime(s.linkSince)}</span></div>}
        {d.linkHistory[0]?.to === null && d.linkHistory[0].reason && <div className="ip"><span className="mut">Alasan</span><span>{d.linkHistory[0].reason}</span></div>}
        <h3>Riwayat pindah jalur</h3>
        {d.linkHistory.length === 0 && <div className="mut">Belum ada perpindahan jalur.</div>}
        {d.linkHistory.length > 0 && (
          <table><thead><tr><th>Dari</th><th>Sampai</th><th>Durasi</th><th>Mode</th><th>SSID</th><th>Alasan</th></tr></thead><tbody>
            {d.linkHistory.map((l, i) => (
              <tr key={i} data-testid={`linkhist-${i}`}>
                <td>{fmtTime(l.from)}</td><td>{l.to === null ? 'berlangsung' : fmtTime(l.to)}</td>
                <td>{fmtDuration(((l.to ?? now) - l.from) / 1000)}</td>
                <td>{l.mode === 'primary' ? 'Utama' : <LinkBadge mode={l.mode} ssid={null} />}</td>
                <td>{l.ssid ?? '—'}</td><td className="mut">{l.reason ?? '—'}</td>
              </tr>
            ))}
          </tbody></table>
        )}
      </div>
      <div className="split">
        <div className="sec"><h3>CPU <span className="mut">24 jam · {range(cpu, '%')}</span></h3><Sparkline points={cpu} width={420} height={48} label="CPU" /></div>
        <div className="sec"><h3>Suhu <span className="mut">24 jam · {range(temp, '°')}</span></h3><Sparkline points={temp} width={420} height={48} label="suhu" /></div>
      </div>
      <div className="split">
        <div className="sec">
          <h3>Riwayat IP</h3>
          {d.ipHistory.length === 0 && <div className="mut">Belum ada data.</div>}
          {d.ipHistory.length > 0 && (
            <table><thead><tr><th>IP</th><th>Dari</th><th>Sampai</th></tr></thead><tbody>
              {d.ipHistory.map((r, i) => <tr key={i}><td>{r.ip}</td><td>{fmtTime(r.from)}</td><td>{r.to === null ? 'sekarang' : fmtTime(r.to)}</td></tr>)}
            </tbody></table>
          )}
        </div>
        <div className="sec">
          <h3>Riwayat putus</h3>
          {d.outages.length === 0 && <div className="mut">Tidak ada putus.</div>}
          {d.outages.length > 0 && (
            <table><thead><tr><th>Dari</th><th>Sampai</th><th>Durasi</th><th>Penyebab</th><th>Bukti</th></tr></thead><tbody>
              {d.outages.map((o, i) => (
                <tr key={i} data-testid={`outage-${i}`}>
                  <td>{fmtTime(o.from)}</td><td>{o.to === null ? 'berlangsung' : fmtTime(o.to)}</td>
                  <td>{fmtDuration(((o.to ?? now) - o.from) / 1000)}</td>
                  <td>{o.cause ? CAUSE_LABEL[o.cause] : 'tidak diketahui'}</td>
                  <td className="mut">{[...new Set(o.evidence.map((e) => e.kind))].join(', ') || '—'}</td>
                </tr>
              ))}
            </tbody></table>
          )}
        </div>
      </div>
      <div className="sec">
        <h3>Kejadian terbaru <span className="mut">24 jam</span></h3>
        {d.events.length === 0 && <div className="mut">Tidak ada kejadian.</div>}
        {d.events.map((e, i) => <div key={i} className="ip"><span className="mut">{fmtTime(e.ts)}</span><b style={{ width: 'auto' }}>{e.kind}</b><span>{e.detail}</span></div>)}
      </div>
      {rebootOpen && (
        <ConfirmBulk count={1} warning="Menghidupkan ulang STB; koneksi terputus beberapa menit."
          onCancel={() => setRebootOpen(false)} onConfirm={() => { setRebootOpen(false); void runPreset('reboot'); }} />
      )}
    </div>
  );
}
