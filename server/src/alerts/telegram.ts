export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number }>;

/** One hung Telegram request must not stall every later alert (flushes are serialized). */
export const TELEGRAM_TIMEOUT_MS = 10_000;

export class TelegramClient {
  constructor(
    private readonly token: string,
    private readonly chatId: string,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
    private readonly timeoutMs: number = TELEGRAM_TIMEOUT_MS,
  ) {}

  private scrub(s: string): string {
    return this.token ? s.split(this.token).join('***') : s;
  }

  async send(text: string): Promise<void> {
    let status: number;
    try {
      const res = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chatId, text }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = res.status;
    } catch (e) {
      throw new Error(`Telegram send failed: ${this.scrub(e instanceof Error ? e.message : String(e))}`);
    }
    if (status !== 200) throw new Error(`Telegram send failed: HTTP ${status}`);
  }
}
