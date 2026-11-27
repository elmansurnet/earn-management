import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  terms: [] as { write: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>; dataCb?: (d: string) => void; cols: number; rows: number }[],
  sockets: [] as FakeSocket[],
}));

class FakeSocket {
  static OPEN = 1;
  OPEN = 1;
  readyState = 0;
  binaryType = '';
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();
  constructor(public url: string) { h.sockets.push(this); }
  send(d: string) { this.sent.push(d); }
}

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80; rows = 24;
    write = vi.fn(); dispose = vi.fn();
    dataCb?: (d: string) => void;
    constructor() { h.terms.push(this as never); }
    loadAddon() {}
    open() {}
    onData(cb: (d: string) => void) { this.dataCb = cb; return { dispose() {} }; }
    onResize() { return { dispose() {} }; }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));

import { TerminalView } from './TerminalView';

beforeEach(() => {
  h.terms.length = 0; h.sockets.length = 0;
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/commands');
});

const open = (s: FakeSocket) => act(() => { s.readyState = 1; s.onopen?.(); });

describe('TerminalView', () => {
  it('connects to the url and forwards keystrokes in the server format', () => {
    render(<TerminalView url="/terminal/STB-1" />);
    const s = h.sockets[0]!;
    expect(s.url).toMatch(/^ws:\/\/[^/]+\/terminal\/STB-1\?cols=80&rows=24$/);
    expect(screen.getByTestId('term-state')).toHaveTextContent('Menghubungkan');
    open(s);
    expect(screen.getByTestId('term-state')).toHaveTextContent('Terhubung');
    h.terms[0]!.dataCb!('ls\r');
    expect(s.sent.map((x) => JSON.parse(x))).toContainEqual({ t: 'data', data: 'ls\r' });
    expect(s.sent.map((x) => JSON.parse(x))).toContainEqual({ t: 'resize', cols: 80, rows: 24 });
  });

  it('shows text frames (server errors) and writes binary frames to the terminal', () => {
    render(<TerminalView url="/breakglass/STB-1" />);
    const s = h.sockets[0]!;
    open(s);
    act(() => s.onmessage?.({ data: 'tailscale not available: boom' }));
    expect(screen.getByRole('status')).toHaveTextContent('tailscale not available: boom');
    act(() => s.onmessage?.({ data: new Uint8Array([104, 105]).buffer }));
    expect(h.terms[0]!.write).toHaveBeenCalledWith(new Uint8Array([104, 105]));
  });

  it('closes the socket and disposes the terminal on unmount', () => {
    const { unmount } = render(<TerminalView url="/terminal/STB-1" />);
    unmount();
    expect(h.sockets[0]!.close).toHaveBeenCalled();
    expect(h.terms[0]!.dispose).toHaveBeenCalled();
  });

  it('close code 4401 navigates to /login', () => {
    render(<TerminalView url="/terminal/STB-1" />);
    act(() => h.sockets[0]!.onclose?.({ code: 4401 }));
    expect(window.location.pathname).toBe('/login');
  });

  it('other close codes show the closed state', () => {
    render(<TerminalView url="/terminal/STB-1" />);
    act(() => h.sockets[0]!.onclose?.({ code: 1011 }));
    expect(screen.getByTestId('term-state')).toHaveTextContent('Terputus');
    expect(window.location.pathname).toBe('/commands');
  });
});
