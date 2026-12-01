# Catatan Rilis Update 2

## Dependensi

- **Node.js minimal kini 22.12** (sebelumnya 20). Node 20 sudah EOL, dan alat build/tes baru (Vite 8, Vitest 5) membutuhkan Node >= 22.12. `server/package.json` dan `web/package.json` kini memuat `"engines": { "node": ">=22.12" }`. Sebelum `npm ci` di VPS, cek `node -v`; bila < 22.12, perbarui Node dulu (lihat PANDUAN-DEPLOYMENT.md §4.1).
- **server**: `zod` 3 -> 4, `@fastify/static` 8 -> 11 (opsi `wildcard: false` tetap), `vitest` 2 -> 5 (dev; `vite` 8 ditambahkan sebagai dev dependency karena peer Vitest 5).
- **web** (dev): `vite` 5 -> 8, `vitest` 2 -> 5, `@vitejs/plugin-react` 4 -> 6, `typescript` 5.5 -> 5.9 (berkas tipe `@vitejs/plugin-react` 6 butuh TypeScript >= 5.6).
- Hasil: `npm audit` dan `npm audit --omit=dev` = **0 vulnerability** di `server` dan `web`. Tidak ada paket yang dibiarkan rentan.

## Fitur baru (ringkasan untuk pengguna)

- **Earning per jam.** Server menyimpan checkpoint total earning tiap jam (jendela menit 20-30 WIB). "Pendapatan hari ini" dan `earned24h` per STB dihitung dari selisih checkpoint, lebih akurat daripada selisih polling 5 menit. "Update terakhir HH:MM" menunjukkan checkpoint terbaru.
- **Withdraw terdeteksi.** Penarikan saldo di EarnApp tidak lagi tampak sebagai pendapatan negatif; ia muncul sebagai info 7 hari di Ikhtisar.
- **Batas hari 07:15 WIB.** Hari earning berganti pukul 07:15 (Pengaturan: Batas hari, Zona waktu). Ringkasan Telegram 08.00 melaporkan hari yang sudah selesai ("Pendapatan kemarin (07:15-07:15)").
- **Jendela checkpoint** (menit mulai/akhir, bawaan 20/30) harus selisih minimal 5 menit (polling tiap 5 menit); jendela yang lebih sempit ditolak.
- **Siklus idle.** STB idle bila N checkpoint per jam berurutan tidak menaikkan total earning (Pengaturan: Siklus idle, bawaan 3). Menggantikan "menit idle".
- **uuid baru otomatis.** Agen 0.3.0 melaporkan uuid EarnApp; instal ulang EarnApp tidak perlu enroll ulang, riwayat uuid disimpan, earning tetap berkesinambungan. Konflik uuid antar-STB ditolak dan diaudit (`station_uuid_conflict`).
- **Mode perawatan.** Per STB, 15-720 menit (bawaan 60): tanpa alert dan tanpa perbaikan otomatis, badge "Perawatan".
- **Hapus STB.** Permanen, dengan konfirmasi ketik nama, opsi mencabut agen dari STB (`agent_uninstall`), `uninstall.sh` dan `install-fleet.sh --uninstall`. Agen yang tertinggal ditolak (4403) dan menunggu 10 menit per percobaan.
- **Agen 0.3.0**, checksum di `docs/RELEASE-CHECKSUMS.txt`.

## Cara memperbarui

Lihat PANDUAN-DEPLOYMENT.md bagian 12.3: backup `/var/lib/earnapp-mgmt/earnapp.db` dulu, `git pull`, `npm ci` + build server dan web, restart `earnapp-mgmt` (migrasi 008/009 otomatis), lalu `install-fleet.sh --reinstall` untuk agen. Jam-jam pertama: pendapatan hari ini/`earned24h` tampil 0 sampai ada minimal 2 checkpoint, dan idle butuh N+1 checkpoint.

## Batasan yang diketahui

- Menghapus STB tidak menutup sesi terminal darurat (break-glass SSH) yang sudah terbuka.
- Preset `agent_uninstall` juga bisa dijalankan dari halaman Perintah (tanpa menghapus STB dari dashboard); agen lalu terputus dan STB tampil offline sampai dihapus atau dipasang ulang.
- Status "ditahan" (suppressed) pada mode perawatan hanya di memori server; tidak bertahan saat server restart (`maintenance_until` tetap tersimpan).
- Hari pertama perangkat baru bisa terhitung kecil (baseline = checkpoint paling awal perangkat itu).
- uuid lama yang tertinggal di dashboard EarnApp tidak dihapus otomatis.
