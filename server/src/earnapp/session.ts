import { chromium } from 'playwright-core';
import { z } from 'zod';

export type EarnappDevice = {
  uuid: string; title: string; rate: number; earned: number; earned_total: number;
  country: string; ips: string[]; uptime: number; total_uptime: number;
};
export type SessionHealth = 'valid' | 'expired' | 'error';
export interface SessionProvider {
  fetchDevices(): Promise<EarnappDevice[]>;
  health(): Promise<SessionHealth>;
}

export class SessionExpiredError extends Error {
  constructor(message = 'EarnApp session expired') { super(message); this.name = 'SessionExpiredError'; }
}

const DEVICES_PATH = '/dashboard/api/devices?appid=earnapp&version=1.694.28';
const DEFAULT_BASE = 'https://earnapp.com';

const DeviceSchema = z.object({
  uuid: z.string(), title: z.string(), rate: z.number(), earned: z.number(),
  earned_total: z.number(), country: z.string(), ips: z.array(z.string()),
  uptime: z.number(), total_uptime: z.number(),
});
const DEFAULT_TIMEOUT_MS = 15000;
export type ProviderOptions = { timeoutMs?: number; log?: (msg: string) => void };

/**
 * Parses per device: one malformed entry (e.g. a null field on a non-STB device) is skipped and
 * counted instead of failing the whole poll. A non-array, or an array with no valid device at
 * all, is still an error.
 */
export function parseDevices(body: unknown, onSkipped?: (n: number) => void): EarnappDevice[] {
  if (!Array.isArray(body)) throw new Error('unexpected dashboard payload');
  const ok: EarnappDevice[] = [];
  for (const d of body) {
    const r = DeviceSchema.safeParse(d);
    if (r.success) ok.push(r.data as EarnappDevice);
  }
  if (body.length > 0 && ok.length === 0) throw new Error('unexpected dashboard payload');
  onSkipped?.(body.length - ok.length);
  return ok;
}

/** Tracks skipped devices and logs the first time any are skipped (not on every poll). */
class SkipCounter {
  skipped = 0;
  private logged = false;
  constructor(private log?: (msg: string) => void) {}
  readonly onSkipped = (n: number) => {
    this.skipped = n;
    if (n > 0 && !this.logged) {
      this.logged = true;
      (this.log ?? ((m) => console.warn(m)))(`earnapp: ${n} dashboard device(s) with unexpected fields skipped`);
    }
  };
}

async function healthOf(p: SessionProvider): Promise<SessionHealth> {
  try { await p.fetchDevices(); return 'valid'; }
  catch (e) { return e instanceof SessionExpiredError ? 'expired' : 'error'; }
}

export class ManualCookieProvider implements SessionProvider {
  private timeoutMs: number;
  private skips: SkipCounter;
  /** Devices skipped as malformed in the latest fetch. */
  get skippedDevices(): number { return this.skips.skipped; }
  constructor(private getCookie: () => string | null, private baseUrl: string = DEFAULT_BASE, opts: ProviderOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.skips = new SkipCounter(opts.log);
  }

  async fetchDevices(): Promise<EarnappDevice[]> {
    const cookie = this.getCookie();
    if (!cookie) throw new SessionExpiredError('no cookie configured');
    try {
      return await this.doFetch(cookie);
    } catch (e) {
      if (e instanceof SessionExpiredError) throw e;
      if (e instanceof Error && e.name === 'TimeoutError') throw new Error('dashboard request timed out');
      throw e;
    }
  }

  private async doFetch(cookie: string): Promise<EarnappDevice[]> {
    const res = await fetch(this.baseUrl + DEVICES_PATH, {
      headers: { cookie, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) {
      throw new SessionExpiredError(`dashboard returned ${res.status}`);
    }
    if (res.status >= 500) throw new Error(`dashboard error ${res.status}`);
    if (!res.ok) throw new Error(`unexpected status ${res.status}`);
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.includes('json')) throw new SessionExpiredError('non-JSON response (login page?)');
    return parseDevices(await res.json(), this.skips.onSkipped);
  }

  health(): Promise<SessionHealth> {
    return healthOf(this);
  }
}

export type PageLike = {
  evaluate(fn: (path: string) => unknown, arg: string): Promise<unknown>;
  url(): string;
};
export type PageHandle = { page: PageLike; dispose(): Promise<void> | void };
export type PageFactory = () => Promise<PageHandle>;

type InPageResult = { status: number; body?: unknown };

const LOGIN_HOST = /(^|\.)google\.com$/;

export class ChromeCdpProvider implements SessionProvider {
  private pageFactory: PageFactory;
  private timeoutMs: number;

  constructor(private cdpUrl: string, pageFactory?: PageFactory, opts: ProviderOptions = {}) {
    this.pageFactory = pageFactory ?? (() => this.defaultPage());
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.skips = new SkipCounter(opts.log);
  }
  private skips: SkipCounter;
  get skippedDevices(): number { return this.skips.skipped; }

  private async defaultPage(): Promise<PageHandle> {
    const browser = await chromium.connectOverCDP(this.cdpUrl, { timeout: this.timeoutMs });
    let opened: { close(): Promise<void> } | null = null;
    try {
      const ctx = browser.contexts()[0] ?? (await browser.newContext());
      const existing = ctx.pages().find((p) => p.url().startsWith(DEFAULT_BASE));
      const page = existing ?? (await ctx.newPage());
      if (!existing) {
        opened = page;
        await page.goto(DEFAULT_BASE + '/dashboard', { waitUntil: 'domcontentloaded', timeout: this.timeoutMs });
      }
      return {
        page: page as unknown as PageLike,
        // browser.close() on a CDP connection only disconnects; Chrome keeps running.
        dispose: async () => {
          try { if (opened) await opened.close(); } catch { /* ignore */ }
          try { await browser.close(); } catch { /* ignore */ }
        },
      };
    } catch (e) {
      try { if (opened) await opened.close(); } catch { /* ignore */ }
      try { await browser.close(); } catch { /* ignore */ }
      throw e;
    }
  }

  private async work(): Promise<EarnappDevice[]> {
    const { page, dispose } = await this.pageFactory();
    try {
      const url = page.url();
      let host = '';
      try { host = new URL(url).hostname; } catch { /* about:blank etc. */ }
      if (LOGIN_HOST.test(host) || /\/(login|signin)/i.test(url)) throw new SessionExpiredError('browser is on a login page');
      // Same-origin fetch inside the page: cookies never leave the browser.
      const r = (await page.evaluate(async (path: string) => {
        const res = await fetch(path, { credentials: 'include', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
        const ct = res.headers.get('content-type') ?? '';
        if (res.status !== 200 || !ct.includes('json')) return { status: res.status === 200 ? 401 : res.status };
        return { status: 200, body: await res.json() };
      }, DEVICES_PATH)) as InPageResult;
      if (r.status === 401 || r.status === 403) throw new SessionExpiredError(`dashboard returned ${r.status}`);
      if (r.status !== 200) throw new Error(`dashboard error ${r.status}`);
      return parseDevices(r.body, this.skips.onSkipped);
    } finally {
      try { await dispose(); } catch { /* ignore */ }
    }
  }

  async fetchDevices(): Promise<EarnappDevice[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error('dashboard request timed out')), this.timeoutMs);
    });
    const job = this.work();
    job.catch(() => {}); // avoid unhandled rejection if the timeout wins
    try { return await Promise.race([job, timeout]); } finally { clearTimeout(timer); }
  }

  health(): Promise<SessionHealth> {
    return healthOf(this);
  }
}
