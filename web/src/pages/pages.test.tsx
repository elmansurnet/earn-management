import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditEntry, CommandBody, CommandLine, Overview as Ov, SettingsView, StationDetail, StationRow } from '../types';

const h = vi.hoisted(() => ({
  state: { overview: null as unknown, live: true },
  login: vi.fn(),
  logout: vi.fn(),
  getStation: vi.fn(),
  getSettings: vi.fn(),
  putSettings: vi.fn(),
  getAudit: vi.fn(),
  getPresets: vi.fn(),
  repair: vi.fn(),
  streamCommands: vi.fn(),
  getCommands: vi.fn(),
  getCommand: vi.fn(),
  reenroll: vi.fn(),
  startMaintenance: vi.fn(),
  endMaintenance: vi.fn(),
  deleteStation: vi.fn(),
}));

vi.mock('../store', () => ({ useOverview: () => h.state }));
vi.mock('../api', () => {
  class ApiError extends Error {
    constructor(public status: number, message: string, public body?: unknown) { super(message); }
  }
  return {
    ApiError, LOGOUT_EVENT: 'earnapp:logout', login: h.login, logout: h.logout, getStation: h.getStation, getSettings: h.getSettings,
    putSettings: h.putSettings, getAudit: h.getAudit, getPresets: h.getPresets, repair: h.repair, streamCommands: h.streamCommands,
    getCommands: h.getCommands, getCommand: h.getCommand, reenroll: h.reenroll, startMaintenance: h.startMaintenance, endMaintenance: h.endMaintenance,
    deleteStation: h.deleteStation,
  };
});
vi.mock('../components/TerminalView', () => ({ TerminalView: ({ url }: { url: string }) => <div data-testid="terminal" data-url={url} /> }));

import { ApiError } from '../api';
import { App } from '../App';
import { navigate } from '../router';
import { Commands } from './Commands';
import { IpEarning } from './IpEarning';
import { Login } from './Login';
import { Settings } from './Settings';
import { StationDetail as StationDetailPage } from './StationDetail';

const PRESETS = [
  { name: 'restart_earnapp', label: 'Restart EarnApp', category: 'EarnApp', danger: 'caution', description: 'Memulai ulang layanan EarnApp.' },
  { name: 'bk_switch', label: 'Pindah ke Wi-Fi backup (10 menit)', category: 'Wi-Fi backup', danger: 'high', description: 'Memindahkan STB ke Wi-Fi backup selama 10 menit.' },
  { name: 'status', label: 'Cek status', category: 'Sistem', danger: 'none', description: 'Uptime.' },
  { name: 'reboot', label: 'Reboot perangkat', category: 'Sistem', danger: 'high', description: 'Menghidupkan ulang STB.' },
];
const LABELS = Object.fromEntries(PRESETS.map((p) => [p.name, p.label]));

const st = (i: number, extra: Partial<StationRow> = {}): StationRow => ({
  name: `STB-${i}`, status: 'earning', cpuPct: 5, tempC: 40, uptimeS: 100, earnappUptimeMs: 1000,
  localIp: `192.168.1.${i}`, publicIp: `1.1.1.${i}`, earned24h: 0, sharedIp: false, autoRepair: false, maintenanceUntil: null, linkMode: 'primary', linkSsid: null, linkSince: null, ...extra,
});
const overview = (stations: StationRow[], extra: Partial<Ov> = {}): Ov => ({
  ts: Date.now(), kpis: { online: stations.length, total: stations.length, earnedToday: 0, avgEarnappUptimeMs: 0, avgStbUptimeS: 0, idle: 0, sharedIpCount: 0, backupCount: 0 },
  stations, unmapped: 0, attention: [], ipRanking: [], sharedIps: [], session: { status: 'valid', checkedAt: null }, warnings: [], dayStart: 0, dayStartLabel: '07:15 WIB', lastEarnUpdate: null, withdrawals: [], ...extra,
});

async function* lines(ls: CommandLine[]): AsyncGenerator<CommandLine> { for (const l of ls) yield l; }
const okRes = { exit_code: 0, stdout: 'hello', stderr: '', timed_out: false };

beforeEach(() => {
  for (const k of ['login', 'logout', 'getStation', 'getSettings', 'putSettings', 'getAudit', 'getPresets', 'repair', 'streamCommands', 'getCommands', 'getCommand', 'reenroll', 'startMaintenance', 'endMaintenance', 'deleteStation'] as const) h[k].mockReset();
  h.deleteStation.mockResolvedValue({ deleted: true, agentUninstall: 'not_requested' });
  h.getCommands.mockResolvedValue([]);
  h.reenroll.mockResolvedValue({ ok: true });
  h.startMaintenance.mockResolvedValue({ maintenanceUntil: Date.now() + 3_600_000 });
  h.endMaintenance.mockResolvedValue(undefined);
  h.getPresets.mockResolvedValue({ labels: LABELS, presets: PRESETS });
  h.getAudit.mockResolvedValue([]);
  h.repair.mockResolvedValue({ started: [] });
  h.streamCommands.mockImplementation((b: CommandBody) => lines(b.targets.map((station) => ({ station, result: okRes }))));
  h.state.overview = overview([1, 2, 3, 4].map((i) => st(i)));
  h.state.live = true;
  window.history.replaceState(null, '', '/');
});

describe('Login', () => {
  const fill = () => {
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'hunter2' } });
    fireEvent.change(screen.getByLabelText('Kode TOTP'), { target: { value: '123456' } });
  };

  it('401 shows an error and keeps the typed values', async () => {
    h.login.mockRejectedValue(new ApiError(401, 'invalid credentials'));
    render(<Login />);
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Masuk' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/salah/i);
    expect(screen.getByLabelText('Password')).toHaveValue('hunter2');
    expect(screen.getByLabelText('Kode TOTP')).toHaveValue('123456');
  });

  it('429 shows the rate limit message', async () => {
    h.login.mockRejectedValue(new ApiError(429, 'too many'));
    render(<Login />);
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Masuk' }));
    expect(await screen.findByText('Terlalu banyak percobaan, coba lagi nanti')).toBeInTheDocument();
  });

  it('success posts the credentials and navigates to /', async () => {
    h.login.mockResolvedValue(undefined);
    window.history.replaceState(null, '', '/login');
    render(<Login />);
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Masuk' }));
    await waitFor(() => expect(window.location.pathname).toBe('/'));
    expect(h.login).toHaveBeenCalledWith('hunter2', '123456');
  });
});

describe('Router', () => {
  it('unknown path renders NotFound', async () => {
    window.history.replaceState(null, '', '/nope/nothing');
    await act(async () => { render(<App />); });
    expect(screen.getByText('Halaman tidak ditemukan')).toBeInTheDocument();
  });

  it('/login renders the login page without nav; logout event goes to /login', async () => {
    await act(async () => { render(<App />); });
    expect(screen.getByRole('navigation')).toBeInTheDocument();
    act(() => { window.dispatchEvent(new Event('earnapp:logout')); });
    expect(window.location.pathname).toBe('/login');
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('navigate() switches pages without reloading', async () => {
    await act(async () => { render(<App />); });
    act(() => navigate('/ip'));
    expect(screen.getByText('0 IP kembar')).toBeInTheDocument();
  });

  it('/commands?stations=a,b preselects those stations', async () => {
    h.state.overview = overview([st(1), st(2), st(3)]);
    window.history.replaceState(null, '', '/commands?stations=STB-1,STB-3');
    await act(async () => { render(<App />); });
    expect(screen.getByRole('checkbox', { name: 'Pilih STB-1' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Pilih STB-2' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Pilih STB-3' })).toBeChecked();
  });
});

describe('Commands', () => {
  const mount = () => act(async () => { render(<Commands />); });
  const pick = (...ns: number[]) => ns.forEach((n) => fireEvent.click(screen.getByRole('checkbox', { name: `Pilih STB-${n}` })));

  it('3 stations + preset need ConfirmBulk, nothing is sent before it, then confirm=3', async () => {
    await mount();
    pick(1, 2, 3);
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'status' } });
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(h.streamCommands).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Jumlah STB' }), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Konfirmasi' }));
    await waitFor(() => expect(h.streamCommands).toHaveBeenCalledTimes(1));
    expect(h.streamCommands).toHaveBeenCalledWith({ targets: ['STB-1', 'STB-2', 'STB-3'], spec: { kind: 'preset', name: 'status' }, timeoutS: 30, confirm: 3 });
  });

  it('a high preset needs ConfirmBulk even for ONE target and sends confirm=1; its description is shown', async () => {
    await mount();
    pick(2);
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'bk_switch' } });
    expect(screen.getByTestId('preset-desc')).toHaveTextContent('Memindahkan STB ke Wi-Fi backup selama 10 menit.');
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(h.streamCommands).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Jumlah STB' }), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Konfirmasi' }));
    await waitFor(() => expect(h.streamCommands).toHaveBeenCalledTimes(1));
    expect(h.streamCommands.mock.calls[0]![0]).toEqual({ targets: ['STB-2'], spec: { kind: 'preset', name: 'bk_switch' }, timeoutS: 30, confirm: 1 });
  });

  it('a caution preset shows its description as a warning before sending', async () => {
    await mount();
    pick(2);
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'restart_earnapp' } });
    expect(screen.getByTestId('preset-desc')).toHaveTextContent('Memulai ulang layanan EarnApp.');
    expect(screen.getByTestId('preset-desc')).toHaveTextContent('Hati-hati');
    expect(h.streamCommands).not.toHaveBeenCalled();
  });

  it('a single target runs without confirm', async () => {
    await mount();
    pick(2);
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'status' } });
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan' }));
    await waitFor(() => expect(h.streamCommands).toHaveBeenCalledTimes(1));
    expect(h.streamCommands.mock.calls[0]![0]).toEqual({ targets: ['STB-2'], spec: { kind: 'preset', name: 'status' }, timeoutS: 30 });
  });

  it('renders per-STB results with distinct classes and text-only output', async () => {
    h.streamCommands.mockImplementation(() => lines([
      { station: 'STB-1', result: okRes },
      { station: 'STB-2', result: { error: 'station offline' } },
      { station: 'STB-3', result: { exit_code: -1, stdout: '<img src=x onerror=alert(1)>', stderr: '', timed_out: true } },
    ]));
    await mount();
    pick(1, 2, 3);
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'status' } });
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Jumlah STB' }), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Konfirmasi' }));
    const r1 = await screen.findByTestId('result-STB-1');
    expect(r1).toHaveClass('ok');
    expect(screen.getByTestId('result-STB-2')).toHaveClass('err');
    expect(screen.getByTestId('result-STB-2')).toHaveTextContent('station offline');
    const r3 = screen.getByTestId('result-STB-3');
    expect(r3).toHaveClass('timeout');
    expect(r3.querySelector('img')).toBeNull();
    expect(r3.querySelector('pre')).toHaveTextContent('<img src=x onerror=alert(1)>');
  });

  it('free shell with exactly 1 target renders the terminal, with >1 a one-line input', async () => {
    await mount();
    fireEvent.click(screen.getByRole('radio', { name: 'Shell bebas' }));
    pick(1);
    expect(screen.getByTestId('terminal')).toHaveAttribute('data-url', '/terminal/STB-1');
    pick(2);
    expect(screen.queryByTestId('terminal')).toBeNull();
    fireEvent.change(screen.getByLabelText('Perintah'), { target: { value: 'uptime' } });
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Jumlah STB' }), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Konfirmasi' }));
    await waitFor(() => expect(h.streamCommands).toHaveBeenCalled());
    expect(h.streamCommands).toHaveBeenCalledWith({ targets: ['STB-1', 'STB-2'], spec: { kind: 'shell', script: 'uptime' }, timeoutS: 30, confirm: 2 });
  });

  it('audit "muat lebih banyak" requests the next page with the cursor', async () => {
    const page = (from: number, n: number): AuditEntry[] => Array.from({ length: n }, (_, i) => ({ id: from - i, ts: 1000, action: `act${from - i}`, detail: null }));
    h.getAudit.mockResolvedValueOnce(page(100, 50)).mockResolvedValueOnce(page(50, 3));
    await mount();
    expect(await screen.findByText('act100')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Muat lebih banyak' }));
    expect(await screen.findByText('act48')).toBeInTheDocument();
    expect(h.getAudit).toHaveBeenNthCalledWith(1, 50, undefined);
    expect(h.getAudit).toHaveBeenNthCalledWith(2, 50, 51);
    expect(screen.queryByRole('button', { name: 'Muat lebih banyak' })).toBeNull();
  });

  it('select all and search', async () => {
    await mount();
    fireEvent.change(screen.getByLabelText('Cari STB'), { target: { value: 'STB-3' } });
    expect(screen.queryByRole('checkbox', { name: 'Pilih STB-1' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Pilih semua' }));
    expect(screen.getByRole('checkbox', { name: 'Pilih STB-3' })).toBeChecked();
  });
});

describe('Settings', () => {
  const view = (extra: Partial<SettingsView> = {}): SettingsView => ({
    session_provider: 'chrome-cdp', cdp_url: 'http://127.0.0.1:9222', cookie_set: false, telegram_token_set: false, telegram_chat_id: null,
    enroll_token_set: false, idle_cycles: 3, day_start: '07:15', tz: 'Asia/Jakarta', earn_window_start_min: 20, earn_window_end_min: 30, notify_backup_wifi: true, auto_repair_global: false, auto_repair_kill_switch: false, auto_repair_groups: [],
    stations: [{ name: 'STB-1', auto_repair: false, group_name: null }, { name: 'STB-2', auto_repair: true, group_name: null }], ...extra,
  });
  const mount = () => act(async () => { render(<Settings />); });

  beforeEach(() => { h.getSettings.mockResolvedValue(view()); });

  it('cookie textarea only for manual-cookie; cleared after save with "cookie tersimpan"; PUT only changed fields; no secret in DOM', async () => {
    h.putSettings.mockResolvedValue(view({ session_provider: 'manual-cookie', cookie_set: true }));
    await mount();
    expect(screen.queryByLabelText('Cookie EarnApp')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Cookie manual' }));
    const ta = screen.getByLabelText('Cookie EarnApp');
    fireEvent.change(ta, { target: { value: 'oauth-token=SUPERSECRET' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Chrome CDP' }));
    expect(screen.queryByLabelText('Cookie EarnApp')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Cookie manual' }));
    fireEvent.change(screen.getByLabelText('Cookie EarnApp'), { target: { value: 'oauth-token=SUPERSECRET' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(h.putSettings).toHaveBeenCalledTimes(1));
    expect(h.putSettings).toHaveBeenCalledWith({ session_provider: 'manual-cookie', earnapp_cookie: 'oauth-token=SUPERSECRET' });
    expect(await screen.findByText('cookie tersimpan')).toBeInTheDocument();
    expect(screen.getByLabelText('Cookie EarnApp')).toHaveValue('');
    expect(document.body.innerHTML).not.toContain('SUPERSECRET');
  });

  it('telegram token is write-only and only changed fields are sent', async () => {
    h.getSettings.mockResolvedValue(view({ telegram_token_set: true, telegram_chat_id: '42' }));
    h.putSettings.mockResolvedValue(view({ telegram_token_set: true, telegram_chat_id: '43' }));
    await mount();
    expect(screen.getByText('token tersimpan')).toBeInTheDocument();
    expect(screen.getByLabelText('Token bot Telegram')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Chat ID Telegram'), { target: { value: '43' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(h.putSettings).toHaveBeenCalledWith({ telegram_chat_id: '43' }));
  });

  it('notify_backup_wifi checkbox reflects the server state and toggling sends exactly that field', async () => {
    h.putSettings.mockResolvedValue(view({ notify_backup_wifi: false }));
    await mount();
    const cb = screen.getByRole('checkbox', { name: 'Beritahu lewat Telegram saat STB pindah ke Wi-Fi backup' });
    expect(cb).toBeChecked();
    fireEvent.click(cb);
    await waitFor(() => expect(h.putSettings).toHaveBeenCalledTimes(1));
    expect(h.putSettings).toHaveBeenCalledWith({ notify_backup_wifi: false });
    await waitFor(() => expect(cb).not.toBeChecked());
    expect(cb).not.toBeDisabled();
  });

  it('notify_backup_wifi initial off state comes from GET; a failed toggle reverts and says "Gagal menyimpan"', async () => {
    h.getSettings.mockResolvedValue(view({ notify_backup_wifi: false }));
    h.putSettings.mockRejectedValue(new ApiError(500, 'boom'));
    await mount();
    const cb = screen.getByRole('checkbox', { name: 'Beritahu lewat Telegram saat STB pindah ke Wi-Fi backup' });
    expect(cb).not.toBeChecked();
    fireEvent.click(cb);
    expect(await screen.findByText(/Gagal menyimpan/)).toBeInTheDocument();
    expect(h.putSettings).toHaveBeenCalledWith({ notify_backup_wifi: true });
    expect(cb).not.toBeChecked();
  });

  it('save with no changes sends nothing', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    expect(h.putSettings).not.toHaveBeenCalled();
    expect(screen.getByText('Tidak ada perubahan')).toBeInTheDocument();
  });

  it('kill switch toggle sends auto_repair_kill_switch and shows the red state', async () => {
    h.putSettings.mockResolvedValue(view({ auto_repair_kill_switch: true }));
    await mount();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Kill switch' }));
    await waitFor(() => expect(h.putSettings).toHaveBeenCalledWith({ auto_repair_kill_switch: true }));
    expect(await screen.findByTestId('kill-state')).toHaveClass('on');
  });

  it('global and per-station toggles send the right field', async () => {
    h.putSettings.mockResolvedValue(view());
    await mount();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Perbaikan otomatis global' }));
    await waitFor(() => expect(h.putSettings).toHaveBeenCalledWith({ auto_repair_global: true }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Auto STB-1' }));
    await waitFor(() => expect(h.putSettings).toHaveBeenCalledWith({ stations: [{ name: 'STB-1', auto_repair: true }] }));
  });

  it('toggling keeps half-typed drafts; Simpan success clears them; failed Simpan keeps them', async () => {
    h.getSettings.mockResolvedValue(view({ session_provider: 'manual-cookie' }));
    h.putSettings.mockResolvedValueOnce(view({ session_provider: 'manual-cookie', auto_repair_kill_switch: true }));
    await mount();
    fireEvent.change(screen.getByLabelText('Cookie EarnApp'), { target: { value: 'ck=SECRET1' } });
    fireEvent.change(screen.getByLabelText('Token bot Telegram'), { target: { value: 'tok123' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Kill switch' }));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Kill switch' })).toBeChecked());
    expect(screen.getByLabelText('Cookie EarnApp')).toHaveValue('ck=SECRET1');
    expect(screen.getByLabelText('Token bot Telegram')).toHaveValue('tok123');
    h.putSettings.mockRejectedValueOnce(new ApiError(400, 'bad'));
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    expect(await screen.findByText(/Gagal menyimpan/)).toBeInTheDocument();
    expect(screen.getByLabelText('Cookie EarnApp')).toHaveValue('ck=SECRET1');
    h.putSettings.mockResolvedValueOnce(view({ session_provider: 'manual-cookie', cookie_set: true, telegram_token_set: true, auto_repair_kill_switch: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    expect(await screen.findByText('cookie tersimpan')).toBeInTheDocument();
    expect(screen.getByLabelText('Cookie EarnApp')).toHaveValue('');
    expect(screen.getByLabelText('Token bot Telegram')).toHaveValue('');
  });

  it('settings writes are sequential, checkboxes are disabled in flight, final state is the last response', async () => {
    let r1!: (v: SettingsView) => void;
    h.putSettings.mockImplementationOnce(() => new Promise<SettingsView>((r) => { r1 = r; }));
    await mount();
    const kill = () => screen.getByRole('checkbox', { name: 'Kill switch' });
    fireEvent.click(kill());
    expect(kill()).toBeDisabled();
    fireEvent.click(kill()); // ignored while in flight
    await waitFor(() => expect(h.putSettings).toHaveBeenCalledTimes(1));
    await act(async () => { r1(view({ auto_repair_kill_switch: true })); });
    expect(kill()).toBeEnabled();
    expect(kill()).toBeChecked();
    h.putSettings.mockResolvedValueOnce(view({ auto_repair_kill_switch: false }));
    fireEvent.click(kill());
    await waitFor(() => expect(h.putSettings).toHaveBeenCalledTimes(2));
    expect(h.putSettings).toHaveBeenNthCalledWith(1, { auto_repair_kill_switch: true });
    expect(h.putSettings).toHaveBeenNthCalledWith(2, { auto_repair_kill_switch: false });
    await waitFor(() => expect(kill()).not.toBeChecked());
  });

  it('a failed toggle reverts the checkbox and shows the error', async () => {
    h.putSettings.mockRejectedValue(new ApiError(500, 'boom'));
    await mount();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Kill switch' }));
    expect(await screen.findByText(/Gagal menyimpan/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Kill switch' })).not.toBeChecked();
  });

  it('shows the new day/cycle/window fields and no "Ambang idle"', async () => {
    await mount();
    expect(screen.getByLabelText('Siklus idle')).toHaveValue(3);
    expect(screen.getByLabelText('Batas hari (HH:MM)')).toHaveValue('07:15');
    expect(screen.getByLabelText('Zona waktu')).toHaveValue('Asia/Jakarta');
    expect(screen.getByLabelText('Jendela checkpoint: menit mulai')).toHaveValue(20);
    expect(screen.getByLabelText('Jendela checkpoint: menit akhir')).toHaveValue(30);
    expect(screen.queryByLabelText(/Ambang idle/)).toBeNull();
  });

  it('sends only the changed new fields', async () => {
    h.putSettings.mockResolvedValue(view({ idle_cycles: 5, day_start: '06:00' }));
    await mount();
    fireEvent.change(screen.getByLabelText('Siklus idle'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('Batas hari (HH:MM)'), { target: { value: '06:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(h.putSettings).toHaveBeenCalledWith({ idle_cycles: 5, day_start: '06:00' }));
  });

  it.each([
    ['Siklus idle', '2.5', /siklus idle/i],
    ['Siklus idle', '25', /siklus idle/i],
    ['Batas hari (HH:MM)', '7:5', /batas hari/i],
    ['Zona waktu', 'Mars/X', /zona waktu/i],
    ['Jendela checkpoint: menit mulai', '40', /jendela checkpoint/i],
  ])('invalid %s=%s shows an inline error and is not sent', async (label, value, re) => {
    await mount();
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    expect(screen.getByRole('alert')).toHaveTextContent(re);
    expect(h.putSettings).not.toHaveBeenCalled();
  });

  it('cookie textarea is masked', async () => {
    h.getSettings.mockResolvedValue(view({ session_provider: 'manual-cookie' }));
    await mount();
    expect(screen.getByLabelText('Cookie EarnApp')).toHaveClass('secret');
  });

  it('shows the session status badge', async () => {
    h.state.overview = overview([], { session: { status: 'expired', checkedAt: null } });
    await mount();
    expect(screen.getByTestId('session-badge')).toHaveTextContent(/kedaluwarsa/i);
  });
});

describe('StationDetail', () => {
  const detail = (): StationDetail => ({
    station: st(1, { status: 'disconnected', cause: 'link_down' }),
    samples: [
      { ts: 1, cpuPct: 10, tempC: 40, uptimeS: 5, earnappActive: true },
      { ts: 2, cpuPct: 20, tempC: 45, uptimeS: 6, earnappActive: true },
    ],
    ipHistory: [{ ip: '9.9.9.9', from: 0, to: null }],
    outages: [{ from: 0, to: 3_600_000, cause: 'dns_fail', kind: 'disconnected', evidence: [{ ts: 1, kind: 'ping_fail' }] }],
    events: [{ ts: 5, kind: 'agent_start', detail: '<b>x</b>' }],
    linkHistory: [],
    primarySsid: null,
    backupSsid: null,
  });
  const mount = () => act(async () => { render(<StationDetailPage name="STB-1" />); });
  beforeEach(() => { h.getStation.mockResolvedValue(detail()); });

  it('renders outage history with cause label, duration and evidence', async () => {
    await mount();
    expect(h.getStation).toHaveBeenCalledWith('STB-1');
    const row = screen.getByTestId('outage-0');
    expect(row).toHaveTextContent('DNS gagal');
    expect(row).toHaveTextContent('1j 0m');
    expect(row).toHaveTextContent('ping_fail');
    expect(screen.getByText('9.9.9.9')).toBeInTheDocument();
    expect(screen.getAllByRole('img', { name: /grafik/i }).length).toBe(2);
    expect(screen.getByText('<b>x</b>')).toBeInTheDocument();
  });

  it('SSH darurat opens the terminal on the breakglass url', async () => {
    await mount();
    expect(screen.queryByTestId('terminal')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'SSH darurat' }));
    expect(screen.getByTestId('terminal')).toHaveAttribute('data-url', '/breakglass/STB-1');
  });

  it('Terminal opens the station terminal', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(screen.getByTestId('terminal')).toHaveAttribute('data-url', '/terminal/STB-1');
  });

  it('Reboot (high) needs the typed confirmation even for one STB and sends confirm=1', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Reboot' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(h.streamCommands).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Jumlah STB' }), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Konfirmasi' }));
    await waitFor(() => expect(h.streamCommands).toHaveBeenCalledTimes(1));
    expect(h.streamCommands).toHaveBeenCalledWith({ targets: ['STB-1'], spec: { kind: 'preset', name: 'reboot' }, confirm: 1 });
  });

  it('Restart EarnApp shows the caution description as text before sending, without a dialog', async () => {
    await mount();
    expect(screen.getByTestId('restart-warning')).toHaveTextContent('Hati-hati: Memulai ulang layanan EarnApp.');
    fireEvent.click(screen.getByRole('button', { name: 'Restart EarnApp' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(h.streamCommands).toHaveBeenCalledTimes(1));
  });

  it('an unknown link mode from a newer server shows the raw string, not blank', async () => {
    h.getStation.mockResolvedValue({ ...detail(), station: st(1, { linkMode: 'mesh' as never }) });
    await mount();
    expect(screen.getByTestId('link-section')).toHaveTextContent('mesh');
  });

  it('shows the Jaringan section: mode, active SSID, reason and link history as text', async () => {
    h.getStation.mockResolvedValue({
      ...detail(), station: st(1, { linkMode: 'backup_wifi', linkSsid: 'BACKUP-NET', linkSince: Date.now() - 3_600_000 }),
      linkHistory: [
        { from: Date.now() - 3_600_000, to: null, mode: 'backup_wifi', ssid: 'BACKUP-NET', reason: 'wifiid <b>gagal</b>' },
        { from: Date.now() - 7_200_000, to: Date.now() - 3_600_000, mode: 'primary', ssid: 'WIFI.ID', reason: null },
      ],
    });
    await mount();
    const sec = screen.getByTestId('link-section');
    expect(within(sec).getByText('Jaringan')).toBeInTheDocument();
    expect(sec).toHaveTextContent('Backup Wi-Fi');
    expect(sec).toHaveTextContent('SSID aktif');
    expect(sec).toHaveTextContent('BACKUP-NET');
    expect(sec).toHaveTextContent('wifiid <b>gagal</b>');
    expect(within(sec).queryByText('gagal')).toBeNull();
    expect(within(sec).getByTestId('linkhist-0')).toHaveTextContent('berlangsung');
    expect(within(sec).getByTestId('linkhist-1')).toHaveTextContent('WIFI.ID');
    expect(within(sec).getByTestId('linkhist-1')).toHaveTextContent('1j 0m');
  });

  it('fix wave S6: Jaringan shows the primary and backup SSID, "-" when unknown', async () => {
    h.getStation.mockResolvedValue({ ...detail(), primarySsid: 'WIFI.ID', backupSsid: 'BACKUP-<i>NET</i>' });
    await mount();
    expect(screen.getByTestId('ssid-primary')).toHaveTextContent('SSID utama');
    expect(screen.getByTestId('ssid-primary')).toHaveTextContent('WIFI.ID');
    expect(screen.getByTestId('ssid-backup')).toHaveTextContent('SSID backup');
    expect(screen.getByTestId('ssid-backup')).toHaveTextContent('BACKUP-<i>NET</i>');
  });

  it('fix wave S6: null primary/backup SSID render as "-"', async () => {
    await mount();
    expect(screen.getByTestId('ssid-primary').textContent).toBe('SSID utama-');
    expect(screen.getByTestId('ssid-backup').textContent).toBe('SSID backup-');
  });

  it('Perbaiki sekarang on a healthy STB needs a second click (it may reboot after 5 min)', async () => {
    h.getStation.mockResolvedValue({ ...detail(), station: st(1, { status: 'earning' }) });
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Perbaiki sekarang' }));
    expect(h.repair).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Klik lagi: STB sehat, tetap perbaiki?' }));
    await waitFor(() => expect(h.repair).toHaveBeenCalledWith(['STB-1']));
  });

  it('Perawatan starts maintenance with the default 60 minutes; the minutes are selectable (15-720)', async () => {
    await mount();
    expect(screen.getByLabelText('Menit perawatan')).toHaveValue('60');
    fireEvent.click(screen.getByRole('button', { name: 'Perawatan' }));
    await waitFor(() => expect(h.startMaintenance).toHaveBeenCalledWith('STB-1', 60));
    expect(screen.getByLabelText('Menit perawatan').querySelectorAll('option')[0]).toHaveValue('15');
    fireEvent.change(screen.getByLabelText('Menit perawatan'), { target: { value: '720' } });
    fireEvent.click(screen.getByRole('button', { name: 'Perawatan' }));
    await waitFor(() => expect(h.startMaintenance).toHaveBeenLastCalledWith('STB-1', 720));
  });

  it('during maintenance the button ends it (Akhiri perawatan) and a notice shows', async () => {
    h.getStation.mockResolvedValue({ ...detail(), station: st(1, { status: 'disconnected', maintenanceUntil: Date.now() + 600_000 }) });
    await mount();
    expect(screen.queryByRole('button', { name: 'Perawatan' })).toBeNull();
    expect(screen.getByTestId('maint-notice')).toHaveTextContent('Perawatan');
    fireEvent.click(screen.getByRole('button', { name: 'Akhiri perawatan' }));
    await waitFor(() => expect(h.endMaintenance).toHaveBeenCalledWith('STB-1'));
  });

  it('Izinkan enroll ulang needs a second click, then calls reenroll', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Izinkan enroll ulang' }));
    expect(h.reenroll).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Klik lagi untuk izinkan enroll ulang' }));
    await waitFor(() => expect(h.reenroll).toHaveBeenCalledWith('STB-1'));
  });

  it('Perbaiki sekarang (bad STB: one click) and Restart EarnApp hit the right endpoints', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Perbaiki sekarang' }));
    await waitFor(() => expect(h.repair).toHaveBeenCalledWith(['STB-1']));
    fireEvent.click(screen.getByRole('button', { name: 'Restart EarnApp' }));
    await waitFor(() => expect(h.streamCommands).toHaveBeenCalledWith({ targets: ['STB-1'], spec: { kind: 'preset', name: 'restart_earnapp' } }));
  });

  it('Hapus STB: dialog warns it is permanent, needs the exact name typed, offers maintenance 60 min and agent uninstall', async () => {
    h.deleteStation.mockResolvedValue({ deleted: true, agentUninstall: 'ok' });
    await mount();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Hapus STB' }));
    const dlg = screen.getByRole('dialog', { name: 'Hapus STB' });
    expect(dlg).toHaveTextContent(/permanen/i);
    expect(dlg).toHaveTextContent(/tidak bisa dibatalkan/i);
    const go = within(dlg).getByRole('button', { name: 'Hapus permanen' });
    expect(go).toBeDisabled();
    fireEvent.click(within(dlg).getByRole('button', { name: 'Aktifkan Perawatan 60 menit' }));
    await waitFor(() => expect(h.startMaintenance).toHaveBeenCalledWith('STB-1', 60));
    const box = within(dlg).getByRole('checkbox', { name: 'Cabut agen dari STB juga' });
    expect(box).toBeEnabled();
    fireEvent.click(box);
    const input = within(dlg).getByRole('textbox', { name: 'Nama STB' });
    fireEvent.change(input, { target: { value: 'stb-1' } }); // case matters
    expect(go).toBeDisabled();
    fireEvent.change(input, { target: { value: 'STB-1' } });
    expect(go).toBeEnabled();
    expect(h.deleteStation).not.toHaveBeenCalled();
    fireEvent.click(go);
    await waitFor(() => expect(h.deleteStation).toHaveBeenCalledWith('STB-1', 'STB-1', true));
    expect(await screen.findByTestId('deleted-notice')).toHaveTextContent('STB-1');
    expect(screen.getByTestId('deleted-notice')).toHaveTextContent(/agen berhasil dicabut/i);
  });

  it('Hapus STB: the uninstall checkbox is disabled for an offline STB; Batal sends nothing', async () => {
    h.getStation.mockResolvedValue({ ...detail(), station: st(1, { status: 'offline' }) });
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Hapus STB' }));
    let dlg = screen.getByRole('dialog', { name: 'Hapus STB' });
    expect(within(dlg).getByRole('checkbox', { name: 'Cabut agen dari STB juga' })).toBeDisabled();
    fireEvent.click(within(dlg).getByRole('button', { name: 'Batal' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.deleteStation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Hapus STB' }));
    dlg = screen.getByRole('dialog', { name: 'Hapus STB' });
    fireEvent.change(within(dlg).getByRole('textbox', { name: 'Nama STB' }), { target: { value: 'STB-1' } });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Hapus permanen' }));
    await waitFor(() => expect(h.deleteStation).toHaveBeenCalledWith('STB-1', 'STB-1', false));
  });

  it('Hapus STB: a server error keeps the dialog open and shows the message', async () => {
    h.deleteStation.mockRejectedValue(new ApiError(400, 'confirmation required: type the station name'));
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Hapus STB' }));
    const dlg = screen.getByRole('dialog', { name: 'Hapus STB' });
    fireEvent.change(within(dlg).getByRole('textbox', { name: 'Nama STB' }), { target: { value: 'STB-1' } });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Hapus permanen' }));
    expect(await within(dlg).findByRole('alert', { name: 'Galat hapus' })).toHaveTextContent('confirmation required');
    expect(screen.queryByTestId('deleted-notice')).toBeNull();
  });

  it('unknown station shows a message', async () => {
    h.getStation.mockRejectedValue(new ApiError(404, 'unknown station'));
    await mount();
    expect(screen.getByText(/tidak ditemukan/i)).toBeInTheDocument();
  });
});

describe('IpEarning', () => {
  it('shows ranking and shared ips from the overview', () => {
    h.state.overview = overview([], { ipRanking: [{ ip: '1.2.3.4', earned7d: 5 }], sharedIps: [{ ip: '5.6.7.8', stations: ['STB-1', 'STB-2'] }] });
    render(<IpEarning />);
    expect(screen.getByText('1.2.3.4')).toBeInTheDocument();
    const shared = screen.getByText('5.6.7.8').closest('.ip') as HTMLElement;
    expect(within(shared).getByText('STB-2')).toBeInTheDocument();
  });
});

describe('final review I2: command history on the Commands page', () => {
  it('lists recent commands and expands one to show per-STB results', async () => {
    h.getCommands.mockResolvedValue([{ id: 'c1', ts: Date.now(), kind: 'preset', body: 'restart_earnapp', source: 'auto_repair', targets: ['STB-2'], done: 1, failed: 1 }]);
    h.getCommand.mockResolvedValue({
      id: 'c1', ts: Date.now(), kind: 'preset', body: 'restart_earnapp', source: 'auto_repair', targets: ['STB-2'], done: 1, failed: 1,
      results: [{ station: 'STB-2', ts: Date.now(), exitCode: null, stdout: '', stderr: '', timedOut: false, error: 'station offline', truncated: false }],
    });
    render(<Commands />);
    const row = await screen.findByTestId('cmd-c1');
    expect(row).toHaveTextContent('restart_earnapp');
    expect(row).toHaveTextContent('auto_repair');
    expect(row).toHaveTextContent('1/1');
    fireEvent.click(within(row).getByRole('button', { name: 'Hasil' }));
    await waitFor(() => expect(h.getCommand).toHaveBeenCalledWith('c1'));
    expect(await screen.findByTestId('cmdres-c1-STB-2')).toHaveTextContent('station offline');
  });

  it('timeout input is capped at 600 s', async () => {
    render(<Commands />);
    expect(screen.getByLabelText('Timeout')).toHaveAttribute('max', '600');
  });
});
