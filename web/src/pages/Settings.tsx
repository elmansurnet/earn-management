import { useEffect, useRef, useState } from 'react';
import { ApiError, getSettings, putSettings } from '../api';
import { useOverview } from '../store';
import type { SessionProviderKind, SettingsPatch, SettingsView } from '../types';

function validTz(tz: string): boolean {
  if (!tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

const SESSION_LABEL = { valid: 'valid', expired: 'kedaluwarsa', error: 'bermasalah' } as const;

/**
 * Secrets (cookie, bot token, enroll token) are write-only: they live only in the input while typing,
 * are sent once, and the inputs are cleared on every successful save. The server only reports `*_set`.
 */
export function Settings() {
  const { overview } = useOverview();
  const [view, setView] = useState<SettingsView | null>(null);
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null);
  const [provider, setProvider] = useState<SessionProviderKind>('manual-cookie');
  const [cdpUrl, setCdpUrl] = useState('');
  const [cookie, setCookie] = useState('');
  const [tgToken, setTgToken] = useState('');
  const [tgChat, setTgChat] = useState('');
  const [enroll, setEnroll] = useState('');
  const [cycles, setCycles] = useState('3');
  const [dayStart, setDayStart] = useState('07:15');
  const [tz, setTz] = useState('Asia/Jakarta');
  const [winStart, setWinStart] = useState('20');
  const [winEnd, setWinEnd] = useState('30');
  const [fieldErr, setFieldErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inflight = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  /** Resets every draft field from the server state (only after a successful "Simpan" or the first load). */
  const adopt = (v: SettingsView) => {
    setView(v);
    setProvider(v.session_provider);
    setCdpUrl(v.cdp_url ?? '');
    setTgChat(v.telegram_chat_id ?? '');
    setCycles(String(v.idle_cycles));
    setDayStart(v.day_start);
    setTz(v.tz);
    setWinStart(String(v.earn_window_start_min));
    setWinEnd(String(v.earn_window_end_min));
    setFieldErr(null);
    setCookie(''); setTgToken(''); setEnroll('');
  };

  useEffect(() => {
    getSettings().then(adopt).catch((e) => {
      if (!(e instanceof ApiError && e.status === 401)) setMsg({ text: 'Gagal memuat pengaturan', bad: true });
    });
  }, []);

  /** Writes are serialized; `onOk` receives the confirmed server state. A failure leaves view and drafts untouched. */
  const send = (patch: SettingsPatch, onOk: (v: SettingsView) => void): Promise<void> => {
    setMsg(null); setBusy(true); inflight.current++;
    const run = queue.current.then(async () => {
      try {
        onOk(await putSettings(patch));
        setMsg({ text: 'Tersimpan', bad: false });
      } catch (e) {
        setMsg({ text: e instanceof ApiError ? `Gagal menyimpan: ${e.message}` : 'Gagal menyimpan', bad: true });
      }
    });
    queue.current = run;
    void run.then(() => { inflight.current--; if (queue.current === run) setBusy(false); });
    return run;
  };
  /** Immediate toggles only touch the confirmed server state, never the drafts. */
  const toggle = (patch: SettingsPatch) => { if (inflight.current) return; void send(patch, setView); };

  if (!view) return <div className="ea">{msg ? <div className="banner">{msg.text}</div> : <div className="mut">Memuat pengaturan…</div>}</div>;

  const save = () => {
    const p: SettingsPatch = {};
    if (provider !== view.session_provider) p.session_provider = provider;
    if (provider === 'chrome-cdp' && cdpUrl.trim() !== (view.cdp_url ?? '')) p.cdp_url = cdpUrl.trim() || null;
    if (provider === 'manual-cookie' && cookie.trim()) p.earnapp_cookie = cookie.trim();
    if (tgToken.trim()) p.telegram_token = tgToken.trim();
    if (tgChat.trim() !== (view.telegram_chat_id ?? '')) p.telegram_chat_id = tgChat.trim() || null;
    if (enroll) p.enroll_token = enroll;
    const intIn = (s: string, lo: number, hi: number): number | null => {
      const n = Number(s);
      return s.trim() !== '' && Number.isInteger(n) && n >= lo && n <= hi ? n : null;
    };
    const nc = intIn(cycles, 1, 24);
    if (nc === null) { setFieldErr('Siklus idle harus bilangan bulat 1-24'); return; }
    const ds = dayStart.trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(ds)) { setFieldErr('Batas hari harus berformat HH:MM (24 jam)'); return; }
    const zone = tz.trim();
    if (!validTz(zone)) { setFieldErr('Zona waktu tidak valid (contoh: Asia/Jakarta)'); return; }
    const ws = intIn(winStart, 0, 59), we = intIn(winEnd, 0, 59);
    if (ws === null || we === null || ws >= we) { setFieldErr('Jendela checkpoint: menit mulai harus lebih kecil dari menit akhir (0-59)'); return; }
    setFieldErr(null);
    if (nc !== view.idle_cycles) p.idle_cycles = nc;
    if (ds !== view.day_start) p.day_start = ds;
    if (zone !== view.tz) p.tz = zone;
    if (ws !== view.earn_window_start_min) p.earn_window_start_min = ws;
    if (we !== view.earn_window_end_min) p.earn_window_end_min = we;
    if (Object.keys(p).length === 0) { setMsg({ text: 'Tidak ada perubahan', bad: false }); return; }
    void send(p, adopt);
  };

  const status = overview?.session.status;

  return (
    <div className="ea">
      <div className="top"><div className="brand">Pengaturan</div></div>
      {msg && <div className={msg.bad ? 'banner' : 'okmsg'} role="status">{msg.text}</div>}

      <div className="sec">
        <h3>Penyedia sesi EarnApp {status && <span className={`badge ${status}`} data-testid="session-badge">Sesi {SESSION_LABEL[status]}</span>}</h3>
        <div className="radio-row">
          <label><input type="radio" name="provider" checked={provider === 'chrome-cdp'} onChange={() => { setProvider('chrome-cdp'); setCookie(''); }} aria-label="Chrome CDP" /> Chrome CDP</label>
          <label><input type="radio" name="provider" checked={provider === 'manual-cookie'} onChange={() => setProvider('manual-cookie')} aria-label="Cookie manual" /> Cookie manual</label>
        </div>
        {provider === 'chrome-cdp' && (
          <div className="field"><label htmlFor="cdp">URL CDP</label>
            <input id="cdp" placeholder="http://127.0.0.1:9222" value={cdpUrl} onChange={(e) => setCdpUrl(e.target.value)} /></div>
        )}
        {provider === 'manual-cookie' && (
          <div className="field"><label htmlFor="ck">Cookie EarnApp</label>
            <textarea id="ck" className="secret" aria-label="Cookie EarnApp" autoComplete="off" spellCheck={false} placeholder="Tempel cookie baru di sini" value={cookie} onChange={(e) => setCookie(e.target.value)} />
            {view.cookie_set && <span className="okmsg">cookie tersimpan</span>}</div>
        )}
      </div>

      <div className="sec">
        <h3>Telegram</h3>
        <div className="field"><label htmlFor="tg">Token bot Telegram</label>
          <input id="tg" type="password" autoComplete="off" aria-label="Token bot Telegram" placeholder={view.telegram_token_set ? 'Isi untuk mengganti' : 'Token bot'} value={tgToken} onChange={(e) => setTgToken(e.target.value)} />
          {view.telegram_token_set && <span className="okmsg">token tersimpan</span>}</div>
        <div className="field"><label htmlFor="tgc">Chat ID Telegram</label>
          <input id="tgc" aria-label="Chat ID Telegram" value={tgChat} onChange={(e) => setTgChat(e.target.value)} /></div>
        <label><input type="checkbox" disabled={busy} aria-label="Beritahu lewat Telegram saat STB pindah ke Wi-Fi backup" checked={view.notify_backup_wifi}
          onChange={(e) => toggle({ notify_backup_wifi: e.target.checked })} /> Beritahu lewat Telegram saat STB pindah ke Wi-Fi backup</label>
      </div>

      <div className="sec">
        <h3>Aturan perbaikan</h3>
        <label><input type="checkbox" disabled={busy} aria-label="Perbaikan otomatis global" checked={view.auto_repair_global} onChange={(e) => toggle({ auto_repair_global: e.target.checked })} /> Perbaikan otomatis untuk semua STB</label>
        <div className={`kill${view.auto_repair_kill_switch ? ' on' : ''}`} data-testid="kill-state">
          <label><input type="checkbox" disabled={busy} aria-label="Kill switch" checked={view.auto_repair_kill_switch} onChange={(e) => toggle({ auto_repair_kill_switch: e.target.checked })} /> Kill switch: hentikan SEMUA perbaikan otomatis</label>
          {view.auto_repair_kill_switch && <div>KILL SWITCH AKTIF: tidak ada perbaikan otomatis yang berjalan.</div>}
        </div>
        <div className="lbl">Otomatis per STB</div>
        <div className="srvlist">
          {view.stations.map((s) => (
            <label key={s.name} style={{ display: 'flex', gap: 6 }}>
              <input type="checkbox" disabled={busy} aria-label={`Auto ${s.name}`} checked={s.auto_repair} onChange={(e) => toggle({ stations: [{ name: s.name, auto_repair: e.target.checked }] })} /> {s.name}
            </label>
          ))}
        </div>
      </div>

      <div className="sec">
        <h3>Ambang &amp; pendaftaran</h3>
        <div className="field"><label htmlFor="cyc">Siklus idle</label>
          <input id="cyc" type="number" min={1} max={24} aria-label="Siklus idle" value={cycles} onChange={(e) => setCycles(e.target.value)} /></div>
        <div className="field"><label htmlFor="ds">Batas hari (HH:MM)</label>
          <input id="ds" aria-label="Batas hari (HH:MM)" placeholder="07:15" value={dayStart} onChange={(e) => setDayStart(e.target.value)} /></div>
        <div className="field"><label htmlFor="tz">Zona waktu</label>
          <input id="tz" aria-label="Zona waktu" placeholder="Asia/Jakarta" value={tz} onChange={(e) => setTz(e.target.value)} /></div>
        <div className="field"><label htmlFor="ws">Jendela checkpoint: menit mulai</label>
          <input id="ws" type="number" min={0} max={59} aria-label="Jendela checkpoint: menit mulai" value={winStart} onChange={(e) => setWinStart(e.target.value)} /></div>
        <div className="field"><label htmlFor="we">Jendela checkpoint: menit akhir</label>
          <input id="we" type="number" min={0} max={59} aria-label="Jendela checkpoint: menit akhir" value={winEnd} onChange={(e) => setWinEnd(e.target.value)} /></div>
        {fieldErr && <span className="err-msg" role="alert">{fieldErr}</span>}
        <div className="field"><label htmlFor="en">Token pendaftaran agen</label>
          <input id="en" type="password" autoComplete="off" aria-label="Token pendaftaran agen" placeholder={view.enroll_token_set ? 'Isi untuk mengganti' : 'Minimal 16 karakter'} value={enroll} onChange={(e) => setEnroll(e.target.value)} />
          {view.enroll_token_set && <span className="okmsg">token tersimpan</span>}</div>
      </div>

      <button className="btn pri" onClick={save}>Simpan</button>
    </div>
  );
}
