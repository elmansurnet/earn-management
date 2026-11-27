import { useSyncExternalStore } from 'react';

/** Tiny History-API router: no dependency, just pushState + a change event. */
const NAV_EVENT = 'earnapp:navigate';

export function navigate(to: string, replace = false): void {
  if (to === window.location.pathname + window.location.search) return;
  if (replace) window.history.replaceState(null, '', to);
  else window.history.pushState(null, '', to);
  window.dispatchEvent(new Event(NAV_EVENT));
}

function subscribe(cb: () => void): () => void {
  window.addEventListener('popstate', cb);
  window.addEventListener(NAV_EVENT, cb);
  return () => { window.removeEventListener('popstate', cb); window.removeEventListener(NAV_EVENT, cb); };
}

const snapshot = (): string => window.location.pathname + window.location.search;

export interface Route { path: string; query: URLSearchParams }

export function useRoute(): Route {
  const s = useSyncExternalStore(subscribe, snapshot);
  const i = s.indexOf('?');
  return { path: i < 0 ? s : s.slice(0, i), query: new URLSearchParams(i < 0 ? '' : s.slice(i + 1)) };
}

/** "/stations/:name" style matcher; returns decoded params or null. */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const a = pattern.split('/').filter(Boolean);
  const b = path.split('/').filter(Boolean);
  if (a.length !== b.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.startsWith(':')) {
      try { params[a[i]!.slice(1)] = decodeURIComponent(b[i]!); } catch { return null; }
    } else if (a[i] !== b[i]) return null;
  }
  return params;
}
