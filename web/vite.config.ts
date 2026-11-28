import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const target = process.env.EARNAPP_SERVER ?? 'http://localhost:8080';

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', sourcemap: false },
  server: { proxy: { '/api': target, '/live': { target, ws: true }, '/terminal': { target, ws: true }, '/breakglass': { target, ws: true } } },
  test: { pool: 'forks', environment: 'jsdom', globals: true, setupFiles: ['./src/test-setup.ts'], css: false, testTimeout: 20000 },
});
