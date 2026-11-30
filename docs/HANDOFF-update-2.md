# Serah-terima: Update 2 (earning per jam, batas hari, idle per siklus, re-ID EarnApp, hapus STB, hardening dependensi)

> Dokumen ini ditulis di akhir sesi Claude Code pertama supaya sesi berikutnya bisa melanjutkan TANPA
> kehilangan konteks. Baca seluruhnya sebelum mengerjakan apa pun. Status: analisis selesai, keputusan desain
> DISETUJUI pemilik, belum ada kode yang diubah untuk update ini. Langkah berikutnya: tulis dokumen desain →
> rencana implementasi → eksekusi (subagent-driven).

## 1. Proyek ini
Dashboard "EarnApp Management" untuk memantau dan mengendalikan 47 STB HG680-P (Armbian Trixie) yang menjalankan
EarnApp. Server Node/TS (Fastify, SQLite, WebSocket) + web React/Vite + agen Go di tiap STB + panduan deployment.
Repo: https://github.com/elmansurnet/earn-management (branch `master`). Folder kerja Windows: `C:\laragon\www\earnapp-management`.
Sudah ter-deploy di VPS (Singapore, aaPanel, Docker Chrome, Tailscale); pemilik puas dengan kinerjanya.

Dokumen kunci: `docs/superpowers/specs/2026-11-27-earnapp-management-design.md` (desain asli),
`docs/superpowers/plans/2026-11-27-earnapp-management.md` + `docs/superpowers/plans/2026-11-28-addendum-stb-scripts-link-docs.md`
(rencana tahap 1 dan 2), `docs/PANDUAN-DEPLOYMENT.md`, `docs/PANDUAN-STB.md`, `docs/superpowers/notes/e2e-checklist.md`.
Skrip STB milik pemilik (jangan diubah, git-ignored karena berisi secret): `skrip-yang-sudah-terpasang/`.

## 2. Fakta lingkungan (penting)
- Mesin dev Windows ini KEKURANGAN MEMORI dan lambat: jalankan SATU proses pada satu waktu; vitest satu FILE per perintah dan
  wajib melihat baris ringkasan ("Tests N passed"); run multi-file bisa berhenti diam-diam dengan exit 0 tanpa ringkasan = BUKAN lulus.
- Go ada LOKAL (bukan di PATH sistem): `export PATH="/c/laragon/www/earnapp-management/.tools/go-extract/go/bin:$PATH" GOPATH="/c/laragon/www/earnapp-management/.tools/gopath"` (Go 1.27.4; `.tools/` git-ignored).
- Build agen: `bash agent/build.sh` (arm64 + armv7, versi sekarang 0.2.1, checksum di `docs/RELEASE-CHECKSUMS.txt`).
- Skrip tooling SDD kadang lambat (>120 dtk): bungkus dengan `timeout`.
- VPS pemilik: DB di `/var/lib/earnapp-mgmt/earnapp.db`, env di `/etc/earnapp-mgmt.env`, unit `earnapp-mgmt`.
  Nama stasiun di DB HURUF KECIL (`stbmans-020`, `stb-whi1`), sedangkan judul perangkat di dashboard EarnApp
  huruf besar (`STBMANS-020`): pemetaan lewat `earnapp_uuid`, bukan nama. 47 stasiun, semuanya sudah terpetakan.
- Cara kerja yang dipakai: skill `superpowers` (brainstorming → writing-plans → subagent-driven-development):
  implementer per tugas → review spec+kualitas → putaran perbaikan → review akhir. Ledger lama di
  `.superpowers/sdd/` (git-ignored; boleh dibaca jika ada, tidak wajib).
- Aturan keamanan yang dipegang: jangan push tanpa diminta pemilik; jangan menaruh secret di git; auth/CSRF/gerbang konfirmasi
  tidak boleh dilemahkan; agen berjalan sebagai root di STB.

## 3. Temuan pemilik dan keputusan yang DISETUJUI
Pemilik menjawab "setuju" untuk rancangan di bawah, termasuk (a) hapus STB permanen dan (b) Mode perawatan 60 menit.

### 3.1 Fakta EarnApp yang dipelajari (BINDING untuk desain)
- Dashboard EarnApp memperbarui earning tiap jam sekitar menit ke-15; aman dibaca di menit 20-30.
- Hari baru di dashboard EarnApp (wilayah Indonesia) = pukul 07.15 WIB; update 07.15 sudah masuk hari baru.
- `GET /dashboard/api/devices` per perangkat: `earned` (periode berjalan; DIRESET KE 0 saat pemilik melakukan WITHDRAW,
  manual maupun otomatis) dan `earned_total` (lifetime perangkat, TIDAK direset, hanya naik). Terverifikasi dari data pemilik:
  STBMANS-032 tgl 27 Nov earned 0,259/earned_total 0,543; tgl 1 Des earned 0,119/earned_total 0,953 (earned turun karena withdraw,
  earned_total naik). Total akun juga direset saat withdraw; lifetime akun tidak.
- Instal ulang EarnApp di STB menghasilkan `uuid` perangkat BARU (`earnapp showid`).

### 3.2 Kondisi kode sekarang (hasil audit) dan masalahnya
1. Poller membaca dashboard tiap 5 menit (`server/src/server.ts` `POLL_MS`) dengan fase acak sejak server start; snapshot menyimpan hanya
   `earned` (`earn_snapshots(uuid, ts, earned, uptime_ms, ips_json)`). Earning tidak diselaraskan ke jam/menit 20-30.
2. "Pendapatan hari ini" (`server/src/api/overview.ts` `localMidnight`, `kpis.earnedToday`) dan ringkasan Telegram
   (`server/src/wiring.ts` `dailySummaryData`) memakai 00.00 zona waktu server, bukan 07.15 WIB.
3. Selisih earning (`deltas()` di overview.ts) memakai `earned` dan MENGABAIKAN penurunan → earning setelah withdraw hilang dan
   hitungan salah di sekitar withdraw.
4. Idle: `server/src/api/stationState.ts` mengukur menit sejak `earned` terakhir berubah dibanding `idle_threshold_min` (90).
   Karena earning naik per jam, satu siklus terlewat sudah memicu idle (~menit ke-32 setelahnya), bukan "N siklus".
5. Agen hanya membaca `earnapp showid` saat membuat koneksi (hello; `agent/internal/link/link.go`, `agent/cmd/agent/main.go`);
   server sudah menerima pembaruan uuid dalam sesi (`server/src/ingest/ws.ts`, pesan dengan `earnapp_uuid`) tapi agen tidak mengirimnya.
   Setelah instal ulang EarnApp: mapping lama dipakai → STB tampak tanpa earning/putus sampai agen reconnect; perbaikan otomatis
   bisa menyala (restart EarnApp, lalu REBOOT setelah 5 menit) padahal pemilik sedang merawat.
6. Tidak ada fitur hapus STB (hanya `POST /api/stations/:name/reenroll`); tidak ada cara mencabut agen dari dashboard.

### 3.3 Rancangan yang disetujui
A. **Dasar hitungan = `earned_total`.** Tambah kolom `earned_total` ke `earn_snapshots` (migrasi baru, nomor berikutnya setelah yang terakhir di
   `server/src/db/migrations/`); poller menyimpannya. Earning per jam/hari = selisih `earned_total` (aman dari withdraw). Baris lama tanpa
   `earned_total`: pakai logika lama (hanya sebagai cadangan). Penurunan `earned` dengan `earned_total` tetap/naik = kejadian
   "Withdraw terdeteksi" (catat di tabel baru atau `events`-serupa, tampilkan di UI sebagai info, bukan pendapatan negatif/hilang).
B. **Checkpoint per jam.** Polling 5 menit tetap untuk uptime/putus. Earning dicatat sebagai checkpoint per jam dari polling sukses pertama
   di jendela menit 20-30 (pengaturan: `earn_window_start_min`=20, `earn_window_end_min`=30). Semua hitungan earning (harian, per jam,
   peringkat IP via `attributeEarnings`) dari checkpoint. Tampilkan "update terakhir HH:MM".
C. **Batas hari bisa diatur:** `day_start` default `07:15`, `tz` default `Asia/Jakarta` (pakai `Intl`, tanpa dependensi baru).
   Baseline hari = checkpoint terakhir SEBELUM batas hari; `earnedToday` = total terbaru − baseline. KPI, ringkasan Telegram,
   `earned24h` memakai batas yang sama.
D. **Idle = N checkpoint berturut-turut tanpa kenaikan `earned_total`**, setelan `idle_cycles` default 3 (gantikan `idle_threshold_min`;
   migrasikan pengaturan lama). Siklus tanpa data tidak dihitung "tidak naik"; belum ada N checkpoint → bukan idle.
   Status `disconnected/offline` tetap lebih prioritas. UI Pengaturan dan panduan disesuaikan.
E. **Instal ulang EarnApp:** agen mengecek `earnapp showid` tiap 5 menit dan setelah event restart EarnApp; jika berubah kirim pesan
   pembaruan uuid (kontrak sudah ada di server; buat pesan agen→server yang tervalidasi zod). Server: perbarui mapping, tulis
   riwayat `station_uuid_history(station_id, uuid, from_ts, to_ts)`, audit, dan jumlahkan earning lintas uuid milik satu stasiun.
   uuid lama yang tertinggal di dashboard EarnApp = "tidak terpetakan" (tidak membuat alert); pemilik boleh menghapusnya di dashboard EarnApp.
F. **Mode perawatan per STB** (default 60 menit, bisa 15-720): selama aktif, tahan alert Telegram dan perbaikan otomatis untuk STB itu
   (status tetap tampil, badge "Perawatan"). Tombol di Detail STB + otomatis ditawarkan saat memicu "Hapus STB"/uninstall. Audit.
G. **Hapus STB (permanen, disetujui):** `DELETE /api/stations/:name` (butuh sesi + CSRF + konfirmasi ketik nama STB): tutup soket agen dengan
   kode 4403 'removed' (agen berhenti mencoba cepat: backoff 10 menit), hapus baris stasiun + data turunan (samples, events, outages,
   station_link, link_history, ip_history, riwayat uuid), pertahankan audit; snapshot earn berdasar uuid dibiarkan/dibersihkan sesuai retensi.
   Opsi "cabut agen dari STB juga" (jika online): kirim preset BARU `agent_uninstall` (kategori Sistem, bahaya `high`, konfirmasi ketik)
   → agen mengirim hasil dulu, lalu (jeda 3 detik, detached via `systemd-run`) menghentikan+menonaktifkan unit, menghapus biner,
   env, state, antrean, unit; EarnApp TIDAK disentuh. Tambah `agent/uninstall.sh` (manual di STB) dan `install-fleet.sh --uninstall`.
   Jika STB offline: hapus saja di server (token tercabut; agen yang muncul lagi ditolak 4401/4403).
H. **Hardening dependensi (permintaan pemilik "zero vulnerability"):** lihat bagian 4.

### 3.4 Pertanyaan terbuka yang boleh diputuskan sendiri (catat sebagai "call saya" di dokumen desain)
Format kejadian withdraw, nama tabel baru, batas bawah/atas pengaturan, wording UI Indonesia, apakah checkpoint disimpan di tabel sendiri
(disarankan: tabel `earn_checkpoints(uuid, hour_ts, ts, earned, earned_total)` diturunkan dari snapshot) atau dihitung on-the-fly.

## 4. Hardening dependensi (hasil `npm audit`, tgl 2026-12-01)
- `web`: `npm audit --omit=dev` = **0 vulnerability** (aman untuk hasil build produksi). Temuan (6: 2 critical, 1 high, 3 moderate)
  hanya di devDependencies: `vite <=6.4.3`/`esbuild` (dev server), `vitest`/`vite-node`/`tinypool` (test runner). Tidak ikut ke hasil `vite build`.
  Zero penuh = upgrade mayor: `vite` 5→8, `vitest` 2→5 (+ `@vitejs/plugin-react`, jsdom/testing-library bila perlu). Uji ulang semua tes web.
- `server` (PRODUKSI, `npm audit --omit=dev` = 4): `@fastify/static <=10.1.1` (4 advisory path traversal/route-guard bypass; kita memakai
  `wildcard:false` dan auth ada di plugin API, tapi tetap harus diperbarui) → `@fastify/static@11` (mayor; sesuaikan opsi); `zod <4.6.6`
  (DoS memori) → `zod@4` (mayor; skema ada di `server/src/protocol.ts`, `server/src/api/*`, `server/src/earnapp/session.ts`, dll); turunannya `glob`/`minimatch`
  ikut selesai. Dev: `vitest` 2→5.
- Setelah upgrade: jalankan tes per file, `npm audit` (semua) dan `npm audit --omit=dev` harus 0 di `web` dan `server`; `npm run build` kedua
  proyek; tes e2e (`server/test/e2e.test.ts`, `e2e-go.test.ts`). Catat bila ada paket yang belum punya perbaikan (jangan memaksakan `npm audit fix --force` buta).
- Jangan menjalankan `npm audit fix --force` langsung di VPS; lakukan di repo, uji, commit, lalu pemilik `git pull` + build di VPS.

## 5. Urutan kerja yang disarankan
1. Tulis dokumen desain `docs/superpowers/specs/2026-12-01-update-2-design.md` dari bagian 3 (jelaskan Pendekatan: A `earned` + heuristik reset ditolak;
   B `earned_total` dipilih) dan commit.
2. `superpowers:writing-plans` → `docs/superpowers/plans/2026-12-01-update-2.md`. Pecah tugas (saran): (U1) migrasi + poller `earned_total` +
   checkpoint + withdraw; (U2) batas hari + KPI/Telegram + pengaturan; (U3) idle per siklus + migrasi setelan + UI/panduan; (U4) agen: pembaruan uuid + server
   riwayat uuid + earning lintas uuid; (U5) mode perawatan; (U6) hapus STB (server + UI + preset `agent_uninstall` + agen + `uninstall.sh` + fleet `--uninstall`);
   (U7) hardening dependensi; (U8) dokumen/panduan + build agen baru (naikkan versi, perbarui checksum) + review akhir.
3. Eksekusi dengan `superpowers:subagent-driven-development`; review akhir model terkuat; satu gelombang perbaikan.
4. Perbarui `docs/PANDUAN-DEPLOYMENT.md` (cara update di VPS: `git pull`, `npm ci`, build, restart; update agen massal `install-fleet.sh --reinstall`).
5. JANGAN push tanpa diminta pemilik.
