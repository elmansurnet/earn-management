import { EventEmitter } from 'node:events';
import type { Sample, AgentEvent, CmdResult, PtyData } from './protocol.js';

export interface BusEvents {
  sample: [stationId: number, sample: Sample];
  agent_event: [stationId: number, event: AgentEvent];
  cmd_result: [stationId: number, result: CmdResult];
  pty_data: [stationId: number, msg: PtyData];
  station_connected: [stationId: number];
  station_disconnected: [stationId: number];
  poll: [info: { ts: number; mapped: number; unmapped: number; unmappedTitles: string[] }];
}

export class Bus extends EventEmitter<BusEvents> {
  constructor() {
    super();
    this.setMaxListeners(0); // many concurrent cmd_result / pty_data listeners are expected
  }
}
