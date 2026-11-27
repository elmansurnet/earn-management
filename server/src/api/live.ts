import type { WebSocket } from 'ws';
import type { LiveMessage } from './types.js';

/** Browser clients of GET /live. */
export class LiveHub {
  private clients = new Set<WebSocket>();

  add(ws: WebSocket): void {
    this.clients.add(ws);
    ws.on('close', () => this.clients.delete(ws));
    ws.on('error', () => { this.clients.delete(ws); ws.terminate(); });
  }

  size(): number { return this.clients.size; }

  broadcast(msg: LiveMessage): void {
    if (this.clients.size === 0) return;
    const text = JSON.stringify(msg);
    for (const ws of this.clients) {
      // Drop slow consumers instead of buffering without bound.
      if (ws.bufferedAmount > 4 * 1024 * 1024) { ws.terminate(); continue; }
      if (ws.readyState === ws.OPEN) ws.send(text);
    }
  }

  closeAll(): void {
    for (const ws of this.clients) ws.terminate();
    this.clients.clear();
  }
}
