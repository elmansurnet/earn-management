import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PresetPicker } from './PresetPicker';
import type { PresetInfo } from '../types';
import { Sparkline } from './Sparkline';

describe('Sparkline', () => {
  it('draws a polyline within the box', () => {
    const { container } = render(<Sparkline points={[1, 5, 3]} width={100} height={20} label="CPU" />);
    const pts = container.querySelector('polyline')!.getAttribute('points')!.split(' ');
    expect(pts).toHaveLength(3);
    expect(screen.getByRole('img', { name: 'Grafik CPU' })).toBeInTheDocument();
  });
  it('renders nothing drawable for fewer than 2 points', () => {
    const { container } = render(<Sparkline points={[1]} />);
    expect(container.querySelector('polyline')).toBeNull();
  });
  it('handles a flat series', () => {
    const { container } = render(<Sparkline points={[3, 3, 3]} />);
    expect(container.querySelector('polyline')!.getAttribute('points')).not.toMatch(/NaN/);
  });
});

const P = (name: string, label: string, category: PresetInfo['category'], danger: PresetInfo['danger'] = 'none', description = `desc ${name}`): PresetInfo =>
  ({ name, label, category, danger, description, timeoutS: 60 });

describe('PresetPicker', () => {
  const list = [
    P('reboot', 'Reboot perangkat', 'Sistem', 'high'),
    P('wifiid_login', 'Login WiFi.id', 'WiFi.id'),
    P('restart_earnapp', 'Restart EarnApp', 'EarnApp', 'caution', 'Memulai ulang layanan EarnApp.'),
    P('bk_diag', 'Diagnosa Wi-Fi backup', 'Wi-Fi backup'),
    P('net_check', 'Cek jaringan', 'Jaringan'),
  ];

  it('lists labels and reports the key', () => {
    const onChange = vi.fn();
    render(<PresetPicker presets={list} value="" onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'bk_diag' } });
    expect(onChange).toHaveBeenCalledWith('bk_diag');
    expect(screen.getByRole('option', { name: 'Diagnosa Wi-Fi backup' })).toBeInTheDocument();
  });

  it('groups by category in the fixed order', () => {
    const { container } = render(<PresetPicker presets={list} value="" onChange={() => {}} />);
    const groups = [...container.querySelectorAll('optgroup')].map((g) => g.getAttribute('label'));
    expect(groups).toEqual(['EarnApp', 'WiFi.id', 'Wi-Fi backup', 'Jaringan', 'Sistem']);
  });

  it('keeps presets of an unknown category as extra groups after the known ones, alphabetical', () => {
    const extra = [...list, P('x1', 'Zeta', 'Zulu' as never), P('x2', 'Alfa', 'Alpha' as never)];
    const { container } = render(<PresetPicker presets={extra} value="" onChange={() => {}} />);
    const groups = [...container.querySelectorAll('optgroup')].map((g) => g.getAttribute('label'));
    expect(groups).toEqual(['EarnApp', 'WiFi.id', 'Wi-Fi backup', 'Jaringan', 'Sistem', 'Alpha', 'Zulu']);
    expect(screen.getByRole('option', { name: 'Alfa' })).toBeInTheDocument();
  });

  it('marks danger with text and shows the description of the selected preset', () => {
    const { rerender } = render(<PresetPicker presets={list} value="" onChange={() => {}} />);
    expect(screen.getByRole('option', { name: /⛔.*Reboot perangkat/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /⚠.*Restart EarnApp/ })).toBeInTheDocument();
    expect(screen.queryByTestId('preset-desc')).toBeNull();
    rerender(<PresetPicker presets={list} value="restart_earnapp" onChange={() => {}} />);
    expect(screen.getByTestId('preset-desc')).toHaveTextContent('Memulai ulang layanan EarnApp.');
    expect(screen.getByTestId('preset-desc')).toHaveTextContent('Hati-hati');
    rerender(<PresetPicker presets={list} value="reboot" onChange={() => {}} />);
    expect(screen.getByTestId('preset-desc')).toHaveTextContent('Konfirmasi');
  });
});
