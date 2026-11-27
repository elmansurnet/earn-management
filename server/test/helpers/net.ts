import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Ports the Fetch spec ("bad ports") makes undici's fetch refuse with "bad port". An ephemeral
 * port from listen(0) occasionally lands on one (e.g. 6000-ish or 10080) and the test flakes.
 */
export const FETCH_BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** listen(0) on 127.0.0.1 again until the port is one fetch accepts. Returns the port. */
export async function listenOnSafePort(server: http.Server, host = '127.0.0.1'): Promise<number> {
  for (let i = 0; i < 20; i++) {
    await new Promise<void>((r) => server.listen(0, host, r));
    const port = (server.address() as AddressInfo).port;
    if (!FETCH_BAD_PORTS.has(port)) return port;
    await new Promise<void>((r) => server.close(() => r()));
  }
  throw new Error('no fetch-safe ephemeral port after 20 tries');
}

/** A currently free, fetch-safe port (for servers that take a port number, e.g. createServer config). */
export async function freeSafePort(): Promise<number> {
  const s = http.createServer();
  const port = await listenOnSafePort(s);
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}
