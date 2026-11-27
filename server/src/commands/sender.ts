import type { Bus } from '../bus.js';
import type { Cmd, CmdResult } from '../protocol.js';

/**
 * Builds the dispatcher's `send`: pushes the cmd to the station and awaits the cmd_result with the
 * same id FROM THAT STATION (`stationIdOf` resolves the addressed station's id; a result reported
 * by any other authenticated station is ignored, so one STB cannot spoof another's result).
 */
export function createSender(
  bus: Bus,
  sendToStation: (station: string, msg: object) => boolean,
  stationIdOf: (station: string) => number | undefined,
  opts: { graceMs?: number } = {},
): (station: string, cmd: Cmd) => Promise<CmdResult> {
  const grace = opts.graceMs ?? 5000;
  return (station, cmd) => new Promise<CmdResult>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const expected = stationIdOf(station);
    const onResult = (from: number, r: CmdResult) => {
      if (r.id !== cmd.id || expected === undefined || from !== expected) return;
      cleanup();
      resolve(r);
    };
    const cleanup = () => { clearTimeout(timer); bus.off('cmd_result', onResult); };
    bus.on('cmd_result', onResult);
    if (!sendToStation(station, cmd)) {
      cleanup();
      reject(new Error('station offline'));
      return;
    }
    timer = setTimeout(() => { cleanup(); reject(new Error('timeout')); }, cmd.timeout_s * 1000 + grace);
  });
}
