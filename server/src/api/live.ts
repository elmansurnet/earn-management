import type { WebSocket } from 'ws';
import type { LiveMessage } from './types.js';

/** Browser clients of GET /live. */
export class LiveHub {
  private clients = new Set<WebSocket>();

  private alive = new Map<WebSocket, () => boolean>();

  /** `alive` is re-checked on every broadcast; a client whose session ended is closed with 4401. */
  add(ws: WebSocket, alive: () => boolean = () => true): void {
    this.clients.add(ws);
    this.alive.set(ws, alive);
    const drop = () => { this.clients.delete(ws); this.alive.delete(ws); };
    ws.on('close', drop);
    ws.on('error', () => { drop(); ws.terminate(); });
  }

  size(): number { return this.clients.size; }

  broadcast(msg: LiveMessage): void {
    if (this.clients.size === 0) return;
    const text = JSON.stringify(msg);
    for (const ws of this.clients) {
      if (!(this.alive.get(ws)?.() ?? true)) {
        this.clients.delete(ws); this.alive.delete(ws);
        ws.close(4401, 'session expired');
        continue;
      }
      // Drop slow consumers instead of buffering without bound.
      if (ws.bufferedAmount > 4 * 1024 * 1024) { ws.terminate(); continue; }
      if (ws.readyState === ws.OPEN) ws.send(text);
    }
  }

  closeAll(): void {
    for (const ws of this.clients) ws.terminate();
    this.clients.clear();
    this.alive.clear();
  }
}
