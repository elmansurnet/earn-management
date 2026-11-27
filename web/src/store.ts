import { useEffect, useState } from 'react';
import { getOverview, LOGOUT_EVENT } from './api';
import type { LiveMessage, Overview } from './types';

export const POLL_MS = 15_000;
const MAX_BACKOFF_MS = 30_000;

export interface LiveOptions {
  onOverview: (o: Overview) => void;
  onConnection?: (live: boolean) => void;
  fetchOverview?: () => Promise<Overview>;
  createSocket?: () => WebSocket;
}

const defaultSocket = (): WebSocket =>
  new WebSocket(`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/live`);

/** Pushes overviews from /live; reconnects with backoff and polls GET /api/overview every 15 s while the socket is down. */
export function startLive(o: LiveOptions): () => void {
  const fetchOverview = o.fetchOverview ?? getOverview;
  const createSocket = o.createSocket ?? defaultSocket;
  let stopped = false;
  let ws: WebSocket | null = null;
  let retry = 1000;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;

  const poll = () => { fetchOverview().then((d) => { if (!stopped) o.onOverview(d); }).catch(() => {}); };
  const startPolling = () => { if (!pollTimer) { poll(); pollTimer = setInterval(poll, POLL_MS); } };
  const stopPolling = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined; } };

  const connect = () => {
    if (stopped) return;
    let sock: WebSocket;
    try { sock = createSocket(); } catch { startPolling(); reconnectTimer = setTimeout(connect, retry); return; }
    ws = sock;
    sock.onopen = () => { retry = 1000; stopPolling(); o.onConnection?.(true); };
    sock.onmessage = (ev) => {
      try {
        const m = JSON.parse(String(ev.data)) as LiveMessage;
        if (m.type === 'overview') o.onOverview(m.data);
      } catch { /* ignore malformed frame */ }
    };
    sock.onclose = (ev) => {
      if (stopped) return;
      o.onConnection?.(false);
      if (ev.code === 4401) { window.dispatchEvent(new Event(LOGOUT_EVENT)); return; }
      startPolling();
      reconnectTimer = setTimeout(connect, retry);
      retry = Math.min(retry * 2, MAX_BACKOFF_MS);
    };
    sock.onerror = () => { try { sock.close(); } catch { /* already closed */ } };
  };

  poll(); // first paint without waiting for the socket
  connect();
  return () => {
    stopped = true;
    clearTimeout(reconnectTimer);
    stopPolling();
    if (ws) { ws.onclose = null; ws.close(); }
  };
}

export function useOverview(): { overview: Overview | null; live: boolean } {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [live, setLive] = useState(false);
  useEffect(() => startLive({ onOverview: setOverview, onConnection: setLive }), []);
  return { overview, live };
}
