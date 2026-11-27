import { chromium } from 'playwright-core';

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

function parseDevices(body: unknown): EarnappDevice[] {
  if (!Array.isArray(body)) throw new Error('unexpected devices payload');
  return body as EarnappDevice[];
}

async function healthOf(p: SessionProvider): Promise<SessionHealth> {
  try { await p.fetchDevices(); return 'valid'; }
  catch (e) { return e instanceof SessionExpiredError ? 'expired' : 'error'; }
}

export class ManualCookieProvider implements SessionProvider {
  constructor(private getCookie: () => string | null, private baseUrl: string = DEFAULT_BASE) {}

  async fetchDevices(): Promise<EarnappDevice[]> {
    const cookie = this.getCookie();
    if (!cookie) throw new SessionExpiredError('no cookie configured');
    const res = await fetch(this.baseUrl + DEVICES_PATH, {
      headers: { cookie, accept: 'application/json' },
      redirect: 'manual',
    });
    if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) {
      throw new SessionExpiredError(`dashboard returned ${res.status}`);
    }
    if (res.status >= 500) throw new Error(`dashboard error ${res.status}`);
    if (!res.ok) throw new Error(`unexpected status ${res.status}`);
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.includes('json')) throw new SessionExpiredError('non-JSON response (login page?)');
    return parseDevices(await res.json());
  }

  health(): Promise<SessionHealth> {
    return healthOf(this);
  }
}

export type PageLike = {
  evaluate(fn: (path: string) => unknown, arg: string): Promise<unknown>;
  url(): string;
};
export type PageFactory = () => Promise<PageLike>;

type InPageResult = { status: number; body?: unknown };

const LOGIN_HOST = /(^|\.)accounts\.google\.com$|(^|\.)google\.com$/;

export class ChromeCdpProvider implements SessionProvider {
  private pageFactory: PageFactory;

  constructor(private cdpUrl: string, pageFactory?: PageFactory) {
    this.pageFactory = pageFactory ?? (() => this.defaultPage());
  }

  private async defaultPage(): Promise<PageLike> {
    const browser = await chromium.connectOverCDP(this.cdpUrl);
    const ctx = browser.contexts()[0] ?? (await browser.newContext());
    const existing = ctx.pages().find((p) => p.url().startsWith(DEFAULT_BASE));
    const page = existing ?? (await ctx.newPage());
    if (!existing) await page.goto(DEFAULT_BASE + '/dashboard', { waitUntil: 'domcontentloaded' });
    return page as unknown as PageLike;
  }

  async fetchDevices(): Promise<EarnappDevice[]> {
    const page = await this.pageFactory();
    const url = page.url();
    let host = '';
    try { host = new URL(url).hostname; } catch { /* about:blank etc. */ }
    if (LOGIN_HOST.test(host) || /\/(login|signin)/i.test(url)) throw new SessionExpiredError('browser is on a login page');
    // Same-origin fetch inside the page: cookies never leave the browser.
    const r = (await page.evaluate(async (path: string) => {
      const res = await fetch(path, { credentials: 'include', headers: { accept: 'application/json' } });
      const ct = res.headers.get('content-type') ?? '';
      if (res.status !== 200 || !ct.includes('json')) return { status: res.status === 200 ? 401 : res.status };
      return { status: 200, body: await res.json() };
    }, DEVICES_PATH)) as InPageResult;
    if (r.status === 401 || r.status === 403) throw new SessionExpiredError(`dashboard returned ${r.status}`);
    if (r.status !== 200) throw new Error(`dashboard error ${r.status}`);
    return parseDevices(r.body);
  }

  health(): Promise<SessionHealth> {
    return healthOf(this);
  }
}
