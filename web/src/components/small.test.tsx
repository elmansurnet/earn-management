import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PresetPicker } from './PresetPicker';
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

describe('PresetPicker', () => {
  it('lists labels and reports the key', () => {
    const onChange = vi.fn();
    render(<PresetPicker presets={{ a: 'Aaa', b: 'Bbb' }} value="" onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'b' } });
    expect(onChange).toHaveBeenCalledWith('b');
    expect(screen.getByRole('option', { name: 'Aaa' })).toBeInTheDocument();
  });
});
