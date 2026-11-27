import { loadConfig, type Config } from './config.js';
import { createServer } from './server.js';

const HARD_EXIT_MS = 10_000;

async function main(): Promise<void> {
  let cfg: Config;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    console.error(`earnapp-server: refusing to start: ${(e as Error).message}`);
    process.exit(1);
  }
  const server = createServer(cfg);
  await server.listen();

  let signals = 0;
  const onSignal = () => {
    if (++signals > 1) process.exit(1); // second signal: force exit
    setTimeout(() => { console.error('earnapp-server: shutdown timed out, forcing exit'); process.exit(1); }, HARD_EXIT_MS).unref();
    server.shutdown().then(() => process.exit(0), (e) => { console.error('earnapp-server: shutdown failed', e); process.exit(1); });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

void main().catch((e) => {
  console.error('earnapp-server: fatal', e);
  process.exit(1);
});
