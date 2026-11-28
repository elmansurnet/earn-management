import { randomUUID } from 'node:crypto';
import type { Bus } from '../bus.js';

/** Sends a message to a connected station; returns false when it is not connected. */
export type StationSend = (station: string, msg: object) => boolean | void;

export interface TerminalSession {
  sid: string;
  write(d: Buffer): void;
  resize(cols: number, rows: number): void;
  close(): void;
  /** Subscribe to data coming back from the agent. Returns an unsubscribe function. */
  onData(cb: (d: Buffer) => void): () => void;
  /** Called once when the AGENT ends the session (its pty_close); the session is then closed. */
  onClose(cb: () => void): void;
}

export class TerminalBridge {
  constructor(private bus: Bus, private send: StationSend) {}

  /** `stationId`: only pty_data / pty_close reported by this station (and this session id) is acted on. */
  open(station: string, stationId: number, cols: number, rows: number): TerminalSession {
    const sid = randomUUID();
    const subs = new Set<(d: Buffer) => void>();
    const closeSubs = new Set<() => void>();
    const listener = (from: number, msg: { sid: string; data: string }) => {
      if (msg.sid !== sid || from !== stationId) return;
      const buf = Buffer.from(msg.data, 'base64');
      for (const cb of [...subs]) cb(buf);
    };
    let closed = false;
    const detach = () => {
      closed = true;
      this.bus.off('pty_data', listener);
      this.bus.off('pty_close', onAgentClose);
      subs.clear();
    };
    const onAgentClose = (from: number, msg: { sid: string }) => {
      if (msg.sid !== sid || from !== stationId || closed) return;
      detach(); // the remote shell already ended: nothing is sent back
      const cbs = [...closeSubs];
      closeSubs.clear();
      for (const cb of cbs) cb();
    };
    this.bus.on('pty_data', listener);
    this.bus.on('pty_close', onAgentClose);
    if (this.send(station, { t: 'pty_open', sid, cols, rows }) === false) {
      detach();
      throw new Error('station offline');
    }
    return {
      sid,
      write: (d) => { if (!closed) this.send(station, { t: 'pty_data', sid, data: d.toString('base64') }); },
      resize: (c, r) => { if (!closed) this.send(station, { t: 'pty_resize', sid, cols: c, rows: r }); },
      onData: (cb) => { subs.add(cb); return () => { subs.delete(cb); }; },
      onClose: (cb) => { if (!closed) closeSubs.add(cb); },
      close: () => {
        if (closed) return;
        detach();
        closeSubs.clear();
        this.send(station, { t: 'pty_close', sid });
      },
    };
  }
}
