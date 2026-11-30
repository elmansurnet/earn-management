import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, deleteStation, endMaintenance, getPresets, getStation, reenroll, repair, startMaintenance, streamCommands, type AgentUninstall } from '../api';
import { navigate } from '../router';
import { Sparkline } from '../components/Sparkline';
import { TerminalView } from '../components/TerminalView';
import { ConfirmBulk } from '../components/ConfirmBulk';
import { LinkBadge } from '../components/LinkBadge';
import { CAUSE_LABEL, fmtDuration, fmtTime, LINK_LABEL, STATUS_LABEL } from '../format';
import { dangerNote } from '../presets';
import type { PresetInfo, StationDetail as Detail, Status } from '../types';

const PILL: Record<Status, string> = { earning: 'ok', idle: 'idle', disconnected: 'bad', offline: 'off' };

const MAINT_MINUTES = [15, 30, 60, 120, 240, 480, 720];

const range = (xs: number[], unit: string) => (xs.length ? `${Math.round(Math.min(...xs))}–${Math.round(Math.max(...xs))}${unit}` : '—');

const UNINSTALL_LABEL: Record<AgentUninstall, string> = {
  ok: 'agen berhasil dicabut dari STB',
  failed: 'agen GAGAL dicabut (jalankan uninstall.sh di STB)',
  skipped_offline: 'agen tidak dicabut karena STB offline (jalankan uninstall.sh di STB)',
  not_requested: 'agen tidak dicabut (jalankan uninstall.sh di STB bila perlu)',
};

/** Permanent delete: the exact station name must be typed; maintenance is offered first. */
function DeleteDialog({ name, online, maintenanceUntil, onMaintenance, onDeleted, onCancel }: {
  name: string; online: boolean; maintenanceUntil: number | null;
  onMaintenance: () => void; onDeleted: (r: AgentUninstall) => void; onCancel: () => void;
}) {
  const [typed, setTyped] = useState('');
  const [uninstall, setUninstall] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ok = typed === name && !busy;
  const submit = async () => {
    if (!ok) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await deleteStation(name, typed, online && uninstall);
      onDeleted(r.agentUninstall);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Gagal menghapus STB');
      setBusy(false);
    }
  };
  return (
    <div className="modal-back">
      <div className="modal" role="dialog" aria-label="Hapus STB">
        <h3>Hapus STB {name}</h3>
        <div className="confirm-warn">
          Penghapusan bersifat permanen dan tidak bisa dibatalkan: STB ini beserta sampel, rollup, kejadian, riwayat putus, IP, jalur
          dan uuid, serta hasil perintahnya dihapus dari server. Log audit tetap disimpan; data earning per uuid dibiarkan.
        </div>
        {maintenanceUntil
          ? <div className="mut">Perawatan aktif sampai {fmtTime(maintenanceUntil)}.</div>
          : (
            <div className="mut">
              Saran: aktifkan perawatan dulu agar tidak ada alert atau perbaikan otomatis selama STB dibongkar.{' '}
              <button className="btn" disabled={busy} onClick={onMaintenance}>Aktifkan Perawatan 60 menit</button>
            </div>
          )}
        <label>
          <input type="checkbox" aria-label="Cabut agen dari STB juga" checked={online && uninstall} disabled={!online || busy}
            onChange={(e) => setUninstall(e.target.checked)} /> Cabut agen dari STB juga
        </label>
        <div className="mut">
          {online
            ? 'Agen dihentikan dan dihapus dari STB (EarnApp tidak disentuh). Bila gagal, STB tetap dihapus.'
            : 'STB offline: agen tidak bisa dicabut dari sini; jalankan uninstall.sh di STB.'}
        </div>
        <div className="mut">Ketik <b>{name}</b> untuk menghapus.</div>
        <input type="text" autoComplete="off" aria-label="Nama STB" value={typed} onChange={(e) => setTyped(e.target.value)} />
        {err && <div className="banner" role="alert" aria-label="Galat hapus">{err}</div>}
        <div className="acts">
          <button className="btn" disabled={busy} onClick={onCancel}>Batal</button>
          <button className="btn dng" disabled={!ok} onClick={() => void submit()}>{busy ? 'Menghapus…' : 'Hapus permanen'}</button>
        </div>
      </div>
    </div>
  );
}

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
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleted, setDeleted] = useState<AgentUninstall | null>(null);
  const deletedRef = useRef(false);

  const load = useCallback(() => {
    if (deletedRef.current) return;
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

  const maintenance60 = async () => {
    setNotice(null);
    try { await startMaintenance(name, 60); setNotice(`Mode perawatan aktif untuk ${name} (60 menit)`); load(); } catch (e) { setNotice(e instanceof ApiError ? e.message : 'Gagal mengaktifkan perawatan'); }
  };

  const onDeleted = (r: AgentUninstall) => { deletedRef.current = true; setDeleteOpen(false); setDeleted(r); };

  if (deleted) {
    return (
      <div className="ea">
        <div className="banner" data-testid="deleted-notice">STB {name} dihapus permanen; {UNINSTALL_LABEL[deleted]}.</div>
        <button className="btn" onClick={() => navigate('/')}>Kembali ke Ikhtisar</button>
      </div>
    );
  }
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
        <button className="btn dng" onClick={() => setDeleteOpen(true)}>Hapus STB</button>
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
      {deleteOpen && (
        <DeleteDialog name={name} online={s.status !== 'offline'} maintenanceUntil={s.maintenanceUntil}
          onMaintenance={() => void maintenance60()} onDeleted={onDeleted} onCancel={() => setDeleteOpen(false)} />
      )}
    </div>
  );
}
