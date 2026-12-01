import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandBody, CommandLine, Overview as Ov, StationRow } from '../types';

const h = vi.hoisted(() => ({
  state: { overview: null as unknown, live: true },
  listeners: new Set<() => void>(),
  streamCommands: vi.fn(),
  repair: vi.fn(),
  getPresets: vi.fn(),
}));

vi.mock('../store', async () => {
  const React = await import('react');
  return {
    useOverview: () => {
      const [, force] = React.useReducer((x: number) => x + 1, 0);
      React.useEffect(() => { h.listeners.add(force); return () => { h.listeners.delete(force); }; }, []);
      return h.state;
    },
  };
});
vi.mock('../api', () => {
  class ApiError extends Error {
    constructor(public status: number, message: string, public body?: unknown) { super(message); }
  }
  return { ApiError, streamCommands: h.streamCommands, repair: h.repair, getPresets: h.getPresets };
});

import { Overview } from './Overview';

const PRESETS = [
  { name: 'restart_earnapp', label: 'Restart EarnApp', category: 'EarnApp', danger: 'caution', description: 'Memulai ulang layanan EarnApp.', timeoutS: 60 },
  { name: 'bk_switch', label: 'Pindah ke Wi-Fi backup (10 menit)', category: 'Wi-Fi backup', danger: 'high', description: 'Memindahkan STB ke Wi-Fi backup selama 10 menit.', timeoutS: 150 },
  { name: 'status', label: 'Cek status', category: 'Sistem', danger: 'none', description: 'Uptime.', timeoutS: 60 },
  { name: 'reboot', label: 'Reboot perangkat', category: 'Sistem', danger: 'high', description: 'Menghidupkan ulang STB.', timeoutS: 60 },
];
const LABELS = Object.fromEntries(PRESETS.map((p) => [p.name, p.label]));


const st = (i: number, extra: Partial<StationRow> = {}): StationRow => ({
  name: `STBMANS-${String(i).padStart(3, '0')}`, status: 'earning', cpuPct: 5, tempC: 40, uptimeS: 100, earnappUptimeMs: 1000,
  localIp: `192.168.1.${i}`, publicIp: `1.1.1.${i}`, earned24h: 0, sharedIp: false, autoRepair: true, maintenanceUntil: null, linkMode: 'primary', linkSsid: null, linkSince: null, ...extra,
});
const overview = (stations: StationRow[], attention: Ov['attention'] = []): Ov => ({
  ts: Date.now(), kpis: { online: stations.length, total: stations.length, earnedToday: 0, avgEarnappUptimeMs: 0, avgStbUptimeS: 0, idle: 0, sharedIpCount: 0, backupCount: 0 },
  stations, unmapped: 0, attention, ipRanking: [], sharedIps: [], session: { status: 'valid', checkedAt: null }, warnings: [], dayStart: 0, dayStartLabel: '07:15 WIB', lastEarnUpdate: null, withdrawals: [],
});
const setOverview = (o: Ov) => act(() => { h.state.overview = o; h.listeners.forEach((f) => f()); });

const mount = () => act(async () => { render(<Overview />); }); // flushes the presets fetch
const tile = (i: number) => screen.getByTestId(`tile-STBMANS-${String(i).padStart(3, '0')}`);
const selectTiles = (...ns: number[]) => ns.forEach((n) => fireEvent.click(tile(n)));

async function* lines(names: string[]): AsyncGenerator<CommandLine> {
  for (const station of names) yield { station, result: { exit_code: 0, stdout: 'ok', stderr: '', timed_out: false } };
}

beforeEach(() => {
  h.listeners.clear();
  h.streamCommands.mockReset().mockImplementation((b: CommandBody) => lines(b.targets));
  h.repair.mockReset().mockResolvedValue({ started: [] });
  h.getPresets.mockReset().mockResolvedValue({ labels: LABELS, presets: PRESETS });
  h.state.overview = overview([st(1), st(2), st(3), st(4)]);
  h.state.live = true;
});

describe('Overview earning info', () => {
  it('shows "Update terakhir HH:MM" and the withdraw list when present', async () => {
    const ts = new Date(2026, 11, 1, 9, 5).getTime();
    h.state.overview = { ...overview([st(1)]), lastEarnUpdate: ts, withdrawals: [{ name: 'STBMANS-001', ts, before: 0.259, after: 0.119 }] };
    await mount();
    expect(screen.getByText('Update terakhir 09:05')).toBeInTheDocument();
    expect(screen.getByText('Withdraw terdeteksi')).toBeInTheDocument();
    expect(screen.getByText(/STBMANS-001: \$0\.26 → \$0\.12/)).toBeInTheDocument();
  });
  it('hides both when there is no data', async () => {
    await mount();
    expect(screen.queryByText(/Update terakhir/)).toBeNull();
    expect(screen.queryByText('Withdraw terdeteksi')).toBeNull();
  });
});

describe('Overview day boundary and IP summaries', () => {
  it('labels Earning hari ini "sejak 07:15 WIB" (not midnight)', async () => {
    await mount();
    expect(screen.getByText('sejak 07:15 WIB')).toBeInTheDocument();
    expect(screen.queryByText(/tengah malam/)).toBeNull();
  });
  it('keeps the IP lists to the top 10 with "Lihat semua" pointing at the IP & Earning tab', async () => {
    h.state.overview = {
      ...overview([st(1)]),
      ipRanking: Array.from({ length: 14 }, (_, i) => ({ ip: `9.9.9.${i + 1}`, earned7d: 50 - i })),
      sharedIps: Array.from({ length: 11 }, (_, i) => ({ ip: `8.8.8.${i + 1}`, stations: ['STBMANS-001', 'STBMANS-002'] })),
    };
    await mount();
    expect(screen.queryByText('9.9.9.11')).toBeNull();
    expect(screen.getByText('9.9.9.10')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Lihat semua (14)' })).toHaveAttribute('href', '/ip');
    expect(screen.getByRole('link', { name: 'Lihat semua (11)' })).toHaveAttribute('href', '/ip');
  });
});

describe('Overview destructive actions', () => {
  it('with several targets Restart opens ConfirmBulk and sends nothing before confirmation', async () => {
    await mount();
    selectTiles(1, 2);
    fireEvent.click(screen.getByRole('button', { name: 'Restart EarnApp' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(h.streamCommands).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Jumlah STB' }), { target: { value: '3' } });
    expect(screen.getByRole('button', { name: 'Konfirmasi' })).toBeDisabled();
    expect(h.streamCommands).not.toHaveBeenCalled();
  });

  it('typing the exact count sends confirm=count with the right targets and shows per-STB results', async () => {
    await mount();
    selectTiles(1, 3, 4);
    fireEvent.click(screen.getByRole('button', { name: 'Reboot' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Jumlah STB' }), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Konfirmasi' }));
    await waitFor(() => expect(h.streamCommands).toHaveBeenCalledTimes(1));
    expect(h.streamCommands).toHaveBeenCalledWith({
      targets: ['STBMANS-001', 'STBMANS-003', 'STBMANS-004'], spec: { kind: 'preset', name: 'reboot' }, confirm: 3,
    });
    await waitFor(() => expect(screen.getByText(/STBMANS-004: exit 0/)).toBeInTheDocument());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('cancel sends nothing', async () => {
    await mount();
    selectTiles(1, 2);
    fireEvent.click(screen.getByRole('button', { name: 'Reboot' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Batal' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.streamCommands).not.toHaveBeenCalled();
  });

  it('targets are snapshotted when the modal opens', async () => {
    await mount();
    selectTiles(1, 2);
    fireEvent.click(screen.getByRole('button', { name: 'Reboot' }));
    // selection changes behind the modal
    fireEvent.click(tile(3));
    fireEvent.click(tile(4));
    expect(screen.getByRole('dialog')).toHaveTextContent('2 STB');
    fireEvent.change(screen.getByRole('textbox', { name: 'Jumlah STB' }), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Konfirmasi' }));
    await waitFor(() => expect(h.streamCommands).toHaveBeenCalled());
    expect(h.streamCommands).toHaveBeenCalledWith(expect.objectContaining({ targets: ['STBMANS-001', 'STBMANS-002'], confirm: 2 }));
  });

  it('a mid-stream error keeps the results received so far and shows the message', async () => {
    h.streamCommands.mockImplementation(async function* () {
      yield { station: 'STBMANS-001', result: { exit_code: 0, stdout: '', stderr: '', timed_out: false } };
      throw new Error('boom');
    });
    await mount();
    selectTiles(1);
    fireEvent.click(screen.getByRole('button', { name: 'Restart EarnApp' }));
    await waitFor(() => expect(screen.getByText(/STBMANS-001: exit 0/)).toBeInTheDocument());
    expect(screen.getByText('Gagal menjalankan perintah')).toBeInTheDocument();
  });

  it('a 409 shows the confirmation-mismatch message', async () => {
    const { ApiError } = await import('../api');
    h.streamCommands.mockImplementation(async function* () { throw new ApiError(409, 'confirmation mismatch', { expected: 2 }); });
    await mount();
    selectTiles(1, 2);
    fireEvent.click(screen.getByRole('button', { name: 'Reboot' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Jumlah STB' }), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Konfirmasi' }));
    await waitFor(() => expect(screen.getByText(/konfirmasi tidak cocok/i)).toBeInTheDocument());
  });

  it('a single target runs without the modal and without confirm', async () => {
    await mount();
    selectTiles(2);
    fireEvent.click(screen.getByRole('button', { name: 'Restart EarnApp' }));
    await waitFor(() => expect(h.streamCommands).toHaveBeenCalledTimes(1));
    expect(h.streamCommands).toHaveBeenCalledWith({ targets: ['STBMANS-002'], spec: { kind: 'preset', name: 'restart_earnapp' } });
  });

  it('"Perbaiki sekarang" repairs exactly that station', async () => {
    h.state.overview = overview([st(1), st(2, { status: 'disconnected' }), st(3, { status: 'disconnected' })], [
      { name: 'STBMANS-002', status: 'disconnected', since: 1, durationMs: 1000, repair: { auto: true } },
      { name: 'STBMANS-003', status: 'disconnected', since: 1, durationMs: 1000, repair: { auto: true } },
    ]);
    await mount();
    fireEvent.click(screen.getAllByRole('button', { name: 'Perbaiki sekarang' })[1]!);
    await waitFor(() => expect(h.repair).toHaveBeenCalledTimes(1));
    expect(h.repair).toHaveBeenCalledWith(['STBMANS-003']);
  });
});

describe('Overview selection hygiene', () => {
  it('prunes selected stations that vanish from the overview', async () => {
    await mount();
    selectTiles(1, 2, 3);
    expect(screen.getByText('3 STB dipilih')).toBeInTheDocument();
    await setOverview(overview([st(1), st(4)]));
    expect(screen.getByText('1 STB dipilih')).toBeInTheDocument();
    // and the pruned name is never sent
    fireEvent.click(screen.getByRole('button', { name: 'Restart EarnApp' }));
    await waitFor(() => expect(h.streamCommands).toHaveBeenCalled());
    expect(h.streamCommands).toHaveBeenCalledWith(expect.objectContaining({ targets: ['STBMANS-001'] }));
  });

  it('removing every selected station hides the selection bar', async () => {
    await mount();
    selectTiles(2);
    await setOverview(overview([st(1)]));
    expect(screen.queryByTestId('selection-bar')).toBeNull();
  });
});

describe('Overview Wi-Fi backup and danger levels', () => {
  it('a high preset ALWAYS needs the typed confirmation, also for one target, and sends confirm=1', async () => {
    await mount();
    selectTiles(2);
    fireEvent.click(screen.getByRole('button', { name: 'Reboot' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(h.streamCommands).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Jumlah STB' }), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Konfirmasi' }));
    await waitFor(() => expect(h.streamCommands).toHaveBeenCalledTimes(1));
    expect(h.streamCommands).toHaveBeenCalledWith({ targets: ['STBMANS-002'], spec: { kind: 'preset', name: 'reboot' }, confirm: 1 });
  });

  it('a high preset from the menu also needs confirmation for one target', async () => {
    await mount();
    selectTiles(2);
    fireEvent.click(screen.getByRole('button', { name: /Perintah/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Pindah ke Wi-Fi backup/ }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Memindahkan STB ke Wi-Fi backup selama 10 menit.');
    expect(h.streamCommands).not.toHaveBeenCalled();
  });

  it('restart/reboot are not duplicated in the menu; a caution preset shows its description in the confirmation', async () => {
    await mount();
    selectTiles(1, 2);
    fireEvent.click(screen.getByRole('button', { name: /Perintah/ }));
    expect(screen.queryByRole('menuitem', { name: /Restart EarnApp/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /Reboot/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Restart EarnApp' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Memulai ulang layanan EarnApp.');
  });

  it('shows the warning strip only when there are warnings; clicking selects the station', async () => {
    await mount();
    expect(screen.queryByText(/Info jaringan/)).toBeNull();
    await setOverview({
      ...overview([st(1), st(2, { linkMode: 'backup_wifi', linkSsid: 'BK' })]), kpis: { ...overview([]).kpis, online: 2, total: 2, backupCount: 1 },
      warnings: [{ name: 'STBMANS-002', kind: 'backup_wifi', since: Date.now(), ssid: 'BK', reason: null }],
    });
    expect(screen.getByText(/Info jaringan \(1\)/)).toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId('warn-STBMANS-002')).getByRole('button', { name: 'STBMANS-002' }));
    expect(screen.getByText('1 STB dipilih')).toBeInTheDocument();
    expect(tile(2)).toHaveAttribute('data-selected', 'true');
  });
});
