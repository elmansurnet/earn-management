export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number }>;

export class TelegramClient {
  constructor(
    private readonly token: string,
    private readonly chatId: string,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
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
      });
      status = res.status;
    } catch (e) {
      throw new Error(`Telegram send failed: ${this.scrub(e instanceof Error ? e.message : String(e))}`);
    }
    if (status !== 200) throw new Error(`Telegram send failed: HTTP ${status}`);
  }
}
