# Catatan Rilis Update 2

## Dependensi

- **Node.js minimal kini 22.12** (sebelumnya 20). Node 20 sudah EOL, dan alat build/tes baru (Vite 8, Vitest 5) membutuhkan Node >= 22.12. `server/package.json` dan `web/package.json` kini memuat `"engines": { "node": ">=22.12" }`. Sebelum `npm ci` di VPS, cek `node -v`; bila < 22.12, perbarui Node dulu (lihat PANDUAN-DEPLOYMENT.md §4.1).
- **server**: `zod` 3 -> 4, `@fastify/static` 8 -> 11 (opsi `wildcard: false` tetap), `vitest` 2 -> 5 (dev; `vite` 8 ditambahkan sebagai dev dependency karena peer Vitest 5).
- **web** (dev): `vite` 5 -> 8, `vitest` 2 -> 5, `@vitejs/plugin-react` 4 -> 6, `typescript` 5.5 -> 5.9 (berkas tipe `@vitejs/plugin-react` 6 butuh TypeScript >= 5.6).
- Hasil: `npm audit` dan `npm audit --omit=dev` = **0 vulnerability** di `server` dan `web`. Tidak ada paket yang dibiarkan rentan.
