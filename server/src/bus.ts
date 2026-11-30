import { EventEmitter } from 'node:events';
import type { LinkMode } from './analytics/linkMode.js';
import type { Sample, AgentEvent, CmdResult, PtyData, PtyClose } from './protocol.js';

export interface BusEvents {
  sample: [stationId: number, sample: Sample];
  agent_event: [stationId: number, event: AgentEvent];
  cmd_result: [stationId: number, result: CmdResult];
  pty_data: [stationId: number, msg: PtyData];
  /** The agent ended a PTY session (shell exited). */
  pty_close: [stationId: number, msg: PtyClose];
  /** Server-detected network mode change (`from` null = first sight). */
  link_mode: [stationId: number, from: LinkMode | null, to: LinkMode, ssid: string | null, station: string];
  station_connected: [stationId: number];
  station_disconnected: [stationId: number];
  /** The station row and its data were deleted (DELETE /api/stations/:name); in-memory state must forget it. */
  station_deleted: [stationId: number, station: string];
  poll: [info: { ts: number; mapped: number; unmapped: number; unmappedTitles: string[] }];
}

export class Bus extends EventEmitter<BusEvents> {
  constructor() {
    super();
    this.setMaxListeners(0); // many concurrent cmd_result / pty_data listeners are expected
  }
}
