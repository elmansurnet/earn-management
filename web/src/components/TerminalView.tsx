import { useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { navigate } from '../router';

type ConnState = 'connecting' | 'open' | 'closed';
const LABEL: Record<ConnState, string> = { connecting: 'Menghubungkan…', open: 'Terhubung', closed: 'Terputus' };

/**
 * xterm.js over a same-origin WebSocket (`/terminal/:station` or `/breakglass/:station`).
 * Server protocol: binary frames = terminal output; text frames = plain status/error messages.
 * Input goes up as JSON text frames {t:'data',data} and {t:'resize',cols,rows}.
 */
export function TerminalView({ url }: { url: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<ConnState>('connecting');
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const term = new Terminal({ cursorBlink: true, fontSize: 13, fontFamily: 'ui-monospace, Consolas, monospace', theme: { background: '#0a0e17' } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    try { fit.fit(); } catch { /* not laid out yet */ }

    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${window.location.host}${url}?cols=${term.cols}&rows=${term.rows}`);
    ws.binaryType = 'arraybuffer';
    const send = (m: unknown) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };

    ws.onopen = () => { setState('open'); send({ t: 'resize', cols: term.cols, rows: term.rows }); };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') { setMessage(ev.data); term.write(`\r\n${ev.data}\r\n`); return; }
      term.write(new Uint8Array(ev.data as ArrayBuffer));
    };
    ws.onclose = (ev) => {
      setState('closed');
      if (ev.code === 4401) navigate('/login');
    };
    ws.onerror = () => { try { ws.close(); } catch { /* already closed */ } };

    const d1 = term.onData((d) => send({ t: 'data', data: d }));
    const d2 = term.onResize(({ cols, rows }) => send({ t: 'resize', cols, rows }));
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { try { fit.fit(); } catch { /* hidden */ } }) : null;
    ro?.observe(el);

    return () => {
      ro?.disconnect();
      d1.dispose(); d2.dispose();
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(); } catch { /* already closed */ }
      term.dispose();
    };
  }, [url]);

  return (
    <div className="termview">
      <div className="termbar"><span className={`dot${state === 'open' ? '' : state === 'closed' ? ' err' : ' warn'}`} /><span data-testid="term-state">{LABEL[state]}</span></div>
      {message && <div className="banner" role="status">{message}</div>}
      <div className="termhost" ref={host} />
    </div>
  );
}
