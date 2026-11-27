# Checklist verifikasi end-to-end (manual, 1 STB nyata + dashboard nyata)

Otomatis: `server/test/e2e.test.ts` (server + agen simulasi, penyedia EarnApp dan Telegram palsu).
Manual: langkah di bawah, dijalankan sekali sebelum produksi dan setelah perubahan besar.

## Cakupan tes otomatis terhadap spec

| Skenario | Isi | Bagian spec |
|---|---|---|
| (a) | dua agen enroll, kirim sampel, keduanya `earning` di `/api/overview` | 6.1, 6.2 |
| (b) | `dns_fail` + uptime 0 dua kali: `disconnected`, outage `dns_fail`, satu pesan Telegram, perbaikan ditahan | 6.2, 6.4, 6.5, 6.6 |
| (c) | `earnapp_stop` + auto-repair: `restart_earnapp` terkirim, `cmd_result` 0 + uptime > 0 menutup outage, pesan pulih | 6.4, 6.5, 6.6, 6.7 |
| (d) | `public_ip` sama: `sharedIps` dan `sharedIp: true` | 6.8 (riwayat/duplikat IP) |
| (e) | agen putus, 3 sampel tertunda dikirim ulang berurutan, tersimpan dengan ts masing-masing | 6.1 |
| (f) | perintah massal: tanpa `confirm` 409 dan tidak ada yang terkirim; `confirm:2` mengalir 2 baris NDJSON | 6.7 |
| (g) | 6 STB `link_down` sekaligus: satu pesan Telegram berkelompok, tidak ada perintah perbaikan | 6.5, 6.6 |
| (h) | tanpa sesi: `/api/overview` 401, `/%61pi/overview` bukan 200, WebSocket `/live` ditolak | 6.8 |

Tidak tercakup otomatis (wajib manual): agen Go nyata, cookie/Chrome EarnApp nyata, terminal PTY dan jalur darurat, kill switch di STB nyata, backup/restore, reboot nyata.

## 1. Pasang agent di 1 STB nyata
1. Di dashboard, Pengaturan: isi `enroll_token` (min. 16 karakter).
2. Di STB jalankan skrip pasang agent dengan nama stasiun (mis. `STB-01`) dan token itu.
3. Cek `systemctl status` agent aktif; di dashboard STB muncul dalam 1 menit dengan CPU, suhu, uptime, IP lokal dan IP publik terisi.
4. Isi `earnapp_uuid` benar; setelah polling berikutnya (maks. 5 menit) status menjadi `earning` dan pendapatan 24 jam terisi.

## 2. Matikan layanan EarnApp: alert dan perbaikan otomatis
1. Aktifkan auto-repair untuk STB itu (Pengaturan, per stasiun).
2. Di STB: `sudo systemctl stop earnapp` (atau `earnapp stop`).
3. Harapan: status `disconnected` dalam 1-2 siklus polling; outage tercatat dengan penyebab `earnapp_stopped`.
4. Harapan: perintah preset `restart_earnapp` berjalan otomatis (cek Audit); layanan hidup kembali.
5. Harapan: Telegram menerima satu pesan masalah dan satu pesan pulih (setelah jendela 2 menit).
6. Ulangi 3 kali dalam 24 jam: percobaan ke-4 tidak jalan, ada pesan "perbaikan otomatis habis".

## 3. Uji cookie manual dengan cookie nyata
1. Pengaturan: penyedia sesi `manual-cookie`, tempel cookie dashboard EarnApp nyata.
2. Harapan: status sesi `valid` setelah poll berikutnya; perangkat terpetakan lewat `earnapp_uuid`; jumlah "tak terpetakan" benar.
3. Hapus/rusak cookie: status sesi `expired`, ada pesan Telegram "Sesi EarnApp kedaluwarsa" (tidak diulang sebelum 6 jam), data dasbor basi tidak dipakai untuk menetapkan `disconnected`.
4. Pastikan cookie tidak pernah muncul di respons `/api/settings` (hanya `cookie_set`).

## 4. Uji penyedia Chrome CDP
1. Jalankan kontainer Chrome (compose), login Google/EarnApp lewat noVNC sekali.
2. Pengaturan: penyedia `chrome-cdp`, `cdp_url` (mis. `http://chrome:9222`). Ganti dari manual ke CDP tanpa restart (hot swap).
3. Harapan: sesi `valid`, perangkat terambil; cookie tidak keluar dari browser.
4. Logout di Chrome atau buka halaman login: sesi `expired` dan alert Telegram.
5. Catatan: mode hemat RAM Chrome (spec 6.3) sengaja belum dibuat; evaluasi setelah uji cookie jangka panjang.

## 5. Uji reboot
1. `Perintah > preset reboot` ke 1 STB (konfirmasi), atau `sudo reboot` langsung.
2. Harapan: sampel berhenti, status `offline` setelah 60 detik, outage `kind=offline`.
3. Setelah naik: agent konek sendiri, sampel masuk, uptime STB lebih kecil dari sebelumnya; outage ditutup dengan penyebab `reboot`; Telegram pulih.

## 6. Riwayat IP dan duplikat
1. Buka detail stasiun: riwayat IP menampilkan IP publik saat ini dengan waktu mulai.
2. Ganti IP (restart modem/PPPoE) atau gunakan 2 STB di jaringan yang sama: IP baru tercatat dan IP lama ditutup.
3. Dua STB berbagi IP publik: keduanya `sharedIp` di tabel, muncul di daftar IP bersama, KPI jumlah IP bersama naik.
4. Peringkat IP (7 hari) mengelompokkan pendapatan per IP dengan wajar.

## 7. Terminal dan jalur darurat (break-glass)
1. Buka terminal stasiun dari dashboard: prompt shell muncul, resize bekerja, `exit` menutup sesi.
2. Cek Audit: `terminal_open` dan `terminal_close` tercatat.
3. Jalur darurat: matikan akses dashboard normal (mis. tailscale putus dari sisi server) lalu pastikan jalur darurat yang disiapkan di Task 12 dapat dipakai dan juga tercatat di Audit.
4. Tanpa sesi login, `/terminal/<stasiun>` ditolak (401/404).

## 8. Kill switch
1. Aktifkan auto-repair global dan kill switch.
2. Matikan EarnApp di STB: status `disconnected` tetapi TIDAK ada perintah perbaikan; alert tetap terkirim.
3. Matikan kill switch: perbaikan otomatis berjalan kembali pada siklus berikutnya.
4. Cabut kabel jaringan 5+ STB sekaligus (atau simulasi): hanya satu pesan Telegram berkelompok, tanpa perbaikan otomatis (mass outage).

## 9. Backup dan restore
1. Hentikan server, salin file SQLite (`DB_PATH`, beserta `-wal`/`-shm` bila ada) ke tempat aman; catat `APP_SECRET` terpisah (tanpa itu cookie dan token Telegram terenkripsi tidak bisa dibaca).
2. Hapus DB, pulihkan salinan, start server.
3. Harapan: stasiun, riwayat sampel, outage dan pengaturan kembali; agent tersambung ulang tanpa enroll ulang (token stasiun tersimpan sebagai hash).
4. Restore dengan `APP_SECRET` salah: server tetap hidup, cookie/token Telegram dianggap kosong (sesi `expired`), tidak crash.

## 10. Penutup
- Jalankan `npx vitest run --pool=forks` di `server/`, `go test ./...` di `agent/`, `npx vitest run` di `web/`: semua hijau.
- Pastikan tidak ada secret (cookie, token Telegram, token enroll) di log server.
