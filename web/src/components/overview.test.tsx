import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useSelection } from '../selection';
import { KpiRow } from './KpiRow';
import { AttentionStrip } from './AttentionStrip';
import { StationGrid } from './StationGrid';
import { StationTable } from './StationTable';
import { SelectionBar } from './SelectionBar';
import { ConfirmBulk } from './ConfirmBulk';
import { IpCards } from './IpCards';
import type { AttentionItem, Kpis, StationRow, Status } from '../types';

const name = (i: number) => `STBMANS-${String(i).padStart(3, '0')}`;

function station(i: number, status: Status = 'earning', extra: Partial<StationRow> = {}): StationRow {
  return {
    name: name(i), status, cpuPct: 10, tempC: 48, uptimeS: 3600, earnappUptimeMs: 7_200_000,
    localIp: `192.168.1.${100 + i}`, publicIp: `125.164.1.${i}`, earned24h: 0.25, sharedIp: false,
    autoRepair: true, ...extra,
  };
}

// 1..24 earning, but 3 is offline, 7 disconnected, 20 & 21 share an IP, 9 hot.
const stations: StationRow[] = Array.from({ length: 24 }, (_, k) => {
  const i = k + 1;
  if (i === 3) return station(i, 'offline', { cpuPct: null, tempC: null, uptimeS: null, earnappUptimeMs: null });
  if (i === 7) return station(i, 'disconnected', { cause: 'dns_fail' });
  if (i === 12) return station(i, 'idle');
  if (i === 9) return station(i, 'earning', { tempC: 64 });
  if (i === 20 || i === 21) return station(i, 'earning', { sharedIp: true, publicIp: '125.164.9.9' });
  return station(i);
});

const kpis: Kpis = { online: 23, total: 24, earnedToday: 8.42, avgEarnappUptimeMs: 78_000_000, avgStbUptimeS: 360_000, idle: 6, sharedIpCount: 2 };

function Harness({ initial = [] as string[], list = stations }: { initial?: string[]; list?: StationRow[] }) {
  const sel = useSelection();
  const seeded = useSeed(sel, initial);
  void seeded;
  return (
    <div>
      <StationGrid stations={list} selected={sel.selected} toggle={sel.toggle} setMany={sel.setMany} />
      <SelectionBar selected={[...sel.selected]} presets={{ status: 'Cek status' }} onClear={sel.clear} onAction={() => {}} />
      <StationTable stations={list} selected={sel.selected} toggle={sel.toggle} setMany={sel.setMany} />
    </div>
  );
}
import { useEffect } from 'react';
function useSeed(sel: ReturnType<typeof useSelection>, initial: string[]) {
  useEffect(() => { if (initial.length) sel.setMany(initial); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
}

const tile = (n: number) => screen.getByTestId(`tile-${name(n)}`);
const rowOrder = () => screen.queryAllByTestId(/^row-/).map((r) => r.getAttribute('data-testid')!.replace('row-', ''));

describe('selection grid <-> table', () => {
  it('click on a grid tile marks the same table row and shows the selection bar', () => {
    render(<Harness />);
    fireEvent.click(tile(20));
    expect(screen.getByTestId('row-STBMANS-020')).toHaveAttribute('data-selected', 'true');
    expect(within(screen.getByTestId('row-STBMANS-020')).getByRole('checkbox')).toBeChecked();
    expect(screen.getByText('1 STB dipilih')).toBeInTheDocument();
    expect(tile(20)).toHaveAttribute('data-selected', 'true');
    expect(screen.getByTestId('row-STBMANS-019')).toHaveAttribute('data-selected', 'false');
  });

  it('click on a selected tile deselects it', () => {
    render(<Harness />);
    fireEvent.click(tile(5));
    fireEvent.click(tile(5));
    expect(screen.queryByTestId('selection-bar')).toBeNull();
  });

  it('dragging from tile 01 to tile 05 selects 5 stations', () => {
    render(<Harness />);
    fireEvent.mouseDown(tile(1));
    for (const n of [2, 3, 4, 5]) fireEvent.mouseEnter(tile(n));
    fireEvent.mouseUp(tile(5));
    expect(screen.getByText('5 STB dipilih')).toBeInTheDocument();
    for (const n of [1, 2, 3, 4, 5]) expect(screen.getByTestId(`row-${name(n)}`)).toHaveAttribute('data-selected', 'true');
    expect(screen.getByTestId(`row-${name(6)}`)).toHaveAttribute('data-selected', 'false');
  });

  it('dragging back shrinks the range and mouseup ends the drag', () => {
    render(<Harness />);
    fireEvent.mouseDown(tile(1));
    for (const n of [2, 3, 4, 5, 4]) fireEvent.mouseEnter(tile(n));
    fireEvent.mouseUp(tile(4));
    fireEvent.mouseEnter(tile(8)); // no longer dragging
    expect(screen.getByText('4 STB dipilih')).toBeInTheDocument();
  });

  it('SelectionBar is not rendered with an empty selection and Batal clears', () => {
    render(<Harness />);
    expect(screen.queryByTestId('selection-bar')).toBeNull();
    fireEvent.click(tile(2));
    expect(screen.getByTestId('selection-bar')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Batal' }));
    expect(screen.queryByTestId('selection-bar')).toBeNull();
  });

  it('select-all checkbox in the table header selects every visible row', () => {
    render(<Harness />);
    fireEvent.click(screen.getByLabelText('Pilih semua'));
    expect(screen.getByText('24 STB dipilih')).toBeInTheDocument();
  });
});

describe('SelectionBar actions', () => {
  it('offers restart, preset menu, terminal, reboot, cancel', () => {
    const onAction = vi.fn();
    render(<SelectionBar selected={['A', 'B']} presets={{ status: 'Cek status', reboot: 'Reboot perangkat', restart_earnapp: 'Restart EarnApp' }} onClear={() => {}} onAction={onAction} />);
    fireEvent.click(screen.getByRole('button', { name: 'Restart EarnApp' }));
    expect(onAction).toHaveBeenLastCalledWith({ kind: 'preset', name: 'restart_earnapp' });
    fireEvent.click(screen.getByRole('button', { name: /Perintah/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Cek status' }));
    expect(onAction).toHaveBeenLastCalledWith({ kind: 'preset', name: 'status' });
    fireEvent.click(screen.getByRole('button', { name: 'Reboot' }));
    expect(onAction).toHaveBeenLastCalledWith({ kind: 'preset', name: 'reboot' });
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(onAction).toHaveBeenLastCalledWith({ kind: 'terminal' });
  });
});

describe('ConfirmBulk', () => {
  it('enables confirm only when the typed number equals count exactly', () => {
    const onConfirm = vi.fn();
    render(<ConfirmBulk count={2} onConfirm={onConfirm} />);
    const btn = screen.getByRole('button', { name: 'Konfirmasi' });
    const input = screen.getByRole('textbox');
    expect(btn).toBeDisabled();
    for (const v of ['02', ' 2', '2 ', '3', '', '2.0']) {
      fireEvent.change(input, { target: { value: v } });
      expect(btn).toBeDisabled();
    }
    fireEvent.change(input, { target: { value: '2' } });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('does not call onConfirm when disabled and calls onCancel', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<ConfirmBulk count={3} onConfirm={onConfirm} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: 'Konfirmasi' }));
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Batal' }));
    expect(onCancel).toHaveBeenCalled();
  });
});

describe('StationTable', () => {
  it('sorts disconnected and offline rows above earning by default', () => {
    render(<Harness />);
    const order = rowOrder();
    expect(order.slice(0, 2)).toEqual([name(7), name(3)]);
    expect(order.indexOf(name(12))).toBe(2); // idle after problems
    expect(order.indexOf(name(1))).toBeGreaterThan(order.indexOf(name(12)));
  });

  it('filter chip "Putus" shows only disconnected rows', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: /^Putus/ }));
    expect(rowOrder()).toEqual([name(7)]);
  });

  it('other chips filter idle, shared IP and hot stations', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: /^Idle/ }));
    expect(rowOrder()).toEqual([name(12)]);
    fireEvent.click(screen.getByRole('button', { name: /^IP kembar/ }));
    expect(rowOrder()).toEqual([name(20), name(21)]);
    fireEvent.click(screen.getByRole('button', { name: /Suhu > 60/ }));
    expect(rowOrder()).toEqual([name(9)]);
    fireEvent.click(screen.getByRole('button', { name: /^Semua/ }));
    expect(rowOrder()).toHaveLength(24);
  });

  it('search filters by name or IP', () => {
    render(<Harness />);
    const box = screen.getByPlaceholderText('Cari nama atau IP…');
    fireEvent.change(box, { target: { value: 'stbmans-015' } });
    expect(rowOrder()).toEqual([name(15)]);
    fireEvent.change(box, { target: { value: '192.168.1.108' } });
    expect(rowOrder()).toEqual([name(8)]);
    fireEvent.change(box, { target: { value: '125.164.9.9' } });
    expect(rowOrder()).toEqual([name(20), name(21)]);
    fireEvent.change(box, { target: { value: 'zzz' } });
    expect(rowOrder()).toEqual([]);
  });

  it('clicking a column header sorts by it and toggles direction', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('columnheader', { name: /^STB/ }));
    expect(rowOrder()[0]).toBe(name(1));
    fireEvent.click(screen.getByRole('columnheader', { name: /^STB/ }));
    expect(rowOrder()[0]).toBe(name(24));
  });
});

describe('StationGrid', () => {
  it('marks shared-IP tiles with data-dup and exposes status', () => {
    render(<Harness />);
    expect(tile(20)).toHaveAttribute('data-dup', 'true');
    expect(tile(21)).toHaveAttribute('data-dup', 'true');
    expect(tile(19)).toHaveAttribute('data-dup', 'false');
    expect(tile(7)).toHaveAttribute('data-status', 'disconnected');
    expect(tile(3)).toHaveAttribute('data-status', 'offline');
    expect(tile(12)).toHaveAttribute('data-status', 'idle');
    expect(tile(1)).toHaveAttribute('data-status', 'earning');
  });

  it('shows a tooltip on hover', () => {
    render(<Harness />);
    fireEvent.mouseEnter(tile(7));
    expect(within(tile(7)).getByText(/DNS gagal/)).toBeInTheDocument();
  });
});

describe('KpiRow', () => {
  it('renders the numbers from kpis', () => {
    render(<KpiRow kpis={kpis} stations={stations} />);
    expect(screen.getByTestId('kpi-online')).toHaveTextContent('23 / 24');
    expect(screen.getByTestId('kpi-earned')).toHaveTextContent('$8.42');
    expect(screen.getByTestId('kpi-uptime')).toHaveTextContent('21j 40m');
    expect(screen.getByTestId('kpi-idle')).toHaveTextContent('6');
    expect(screen.getByTestId('kpi-shared')).toHaveTextContent('2');
    expect(screen.getByText(/uptime STB 4h 4j/)).toBeInTheDocument();
  });
});

describe('AttentionStrip', () => {
  const items: AttentionItem[] = [
    { name: name(7), status: 'disconnected', cause: 'dns_fail', since: 1, durationMs: 38 * 60_000, repair: { auto: true, state: 'started' } },
    { name: name(3), status: 'offline', since: 1, durationMs: 9 * 60_000, repair: { auto: false } },
  ];

  it('renders Perbaiki sekarang per item and calls back with the station', () => {
    const onRepair = vi.fn();
    render(<AttentionStrip items={items} onRepair={onRepair} />);
    const buttons = screen.getAllByRole('button', { name: 'Perbaiki sekarang' });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]!);
    expect(onRepair).toHaveBeenCalledWith(name(3));
    expect(screen.getByText(/Perlu perhatian \(2\)/)).toBeInTheDocument();
    expect(screen.getByText(/DNS gagal/)).toBeInTheDocument();
  });

  it('renders nothing without items', () => {
    const { container } = render(<AttentionStrip items={[]} onRepair={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('IpCards', () => {
  it('lists ranking and shared IPs', () => {
    render(<IpCards ipRanking={[{ ip: '1.1.1.1', earned7d: 2 }, { ip: '2.2.2.2', earned7d: 1 }]} sharedIps={[{ ip: '9.9.9.9', stations: [name(20), name(21)] }]} />);
    expect(screen.getByText('1.1.1.1')).toBeInTheDocument();
    expect(screen.getByText('$2.00')).toBeInTheDocument();
    expect(screen.getByText('9.9.9.9')).toBeInTheDocument();
    expect(screen.getByText(name(21))).toBeInTheDocument();
  });
});

describe('select-all with a filter', () => {
  it('checking selects only filtered rows; unchecking removes only filtered rows, keeping hidden selections', () => {
    render(<Harness />);
    fireEvent.click(tile(1)); // hidden by the filter below
    fireEvent.click(screen.getByRole('button', { name: /^Idle/ }));
    const all = screen.getByLabelText('Pilih semua');
    fireEvent.click(all);
    expect(screen.getByText('2 STB dipilih')).toBeInTheDocument();
    expect(all).toBeChecked();
    fireEvent.click(all);
    expect(screen.getByText('1 STB dipilih')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Semua/ }));
    expect(screen.getByTestId('row-STBMANS-001')).toHaveAttribute('data-selected', 'true');
    expect(screen.getByTestId('row-STBMANS-012')).toHaveAttribute('data-selected', 'false');
  });
});

describe('tile accessibility', () => {
  it('aria-label and title carry the status text, not only colour', () => {
    render(<Harness />);
    expect(tile(7)).toHaveAttribute('aria-label', 'STBMANS-007, putus EarnApp');
    expect(tile(7)).toHaveAttribute('title', 'STBMANS-007, putus EarnApp');
    expect(tile(3)).toHaveAttribute('aria-label', 'STBMANS-003, offline');
    expect(tile(12)).toHaveAttribute('aria-label', 'STBMANS-012, idle');
    expect(tile(1)).toHaveAttribute('aria-label', 'STBMANS-001, earning');
    expect(tile(20)).toHaveAttribute('aria-label', 'STBMANS-020, earning, IP kembar');
  });
});
