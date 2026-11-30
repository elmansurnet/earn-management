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
2. Pengaturan: penyedia `chrome-cdp`, `cdp_url` `http://127.0.0.1:9222` (CDP hanya dipublikasi ke loopback VPS). Ganti dari manual ke CDP tanpa restart (hot swap).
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

## 10. Uji di STB nyata: Wi-Fi backup (wifiid-stb)
Prasyarat: agen terbaru jalan di STB uji, `wifiid-stb` terpasang dengan profil backup (`/etc/wifiid-stb`), Telegram aktif.
1. Dashboard: STB uji tanpa lencana (jalur utama), `linkMode` primary di detail.
2. Di STB: `sudo wifiid-stb --bk-switch 5` (pindah ke Wi-Fi backup 5 menit).
3. Harapan dalam ~1 menit (sampel tiap 15 detik): lencana biru **Backup Wi-Fi** + SSID backup di tabel, peringatan informasi di atas tabel, KPI jumlah backup naik; status tetap `earning`; TIDAK ada outage, TIDAK ada perintah perbaikan (cek Audit dan Riwayat perintah). Telegram: satu pesan "Wi-Fi backup" (setelah jendela pengelompokan 2 menit).
4. Di STB: `sudo wifiid-stb --bk-primary`. Harapan dalam ~1 menit: lencana hilang, mode kembali primary; Telegram: satu pesan "kembali ke jalur utama".
5. Ulangi lewat dashboard: preset `bk_switch` (high, perlu konfirmasi) lalu `bk_primary`; hasil perintah tampil, lencana muncul/hilang seperti di atas.
6. Detail STB: riwayat mode jaringan mencatat primary -> backup_wifi -> primary dengan waktu.

## 11. Uji asap preset di satu STB
Jalankan dari dashboard ke SATU STB, periksa hasil (exit 0, output masuk akal, tidak terpotong waktu):
- `status` (uptime, beban, suhu, disk, memori), `wifiid_status`, `net_check` (`stb-net-setup check`, hanya baca), `wifi_qc` (sekitar 1 menit; batas waktunya 120 detik milik preset, bukan 30 detik bawaan permintaan).
- Riwayat perintah menampilkan keempatnya dengan hasil; Audit mencatat `command`.

## 12. Uji agen yang hanya bisa di Linux (Linux box atau STB)
Di Windows sebagian uji `internal/exec` di-skip (PTY, process group, kepemilikan update.sh) dan `server/test/e2e-go.test.ts` (g) terminal di-skip. Jalankan di Linux (arm64 STB dengan Go, atau PC Linux):
1. `cd agent && go test ./...` (native) -> semua `ok`, terutama `internal/exec` (`exec_linux_test.go`: PTY, kill process group saat timeout, cek pemilik/mode `/etc/earnapp-agent/update.sh`) dan `internal/link` (`link_linux_test.go`).
2. Kepemilikan update.sh (uji `TestUpdateScriptDecision` hanya menguji aturannya; `lstatInfo` sungguhan hanya ada di Linux): di STB buat `/etc/earnapp-agent/update.sh` berisi `echo update-ok`, `sudo chown root:root` + `sudo chmod 700`, jalankan preset `update_agent` -> output `update-ok`. Lalu `sudo chmod 777` -> preset menolak dengan alasan "dapat ditulis group/others"; `sudo chown nobody` -> "bukan milik root"; ganti dengan symlink -> ditolak. Hapus berkas sesudahnya.
3. `cd server && npx vitest run --pool=forks test/e2e-go.test.ts` di Linux: skenario (g) terminal PTY ikut jalan (bukan skip).

## 13. Token ditolak (4401) dan enroll ulang
1. Gejala: `journalctl -u earnapp-agent` berisi `server rejected the token (close 4401)`, STB `offline` di dashboard; agen mencoba lagi tiap ~30 detik (tidak membanjiri) dan antrean sampelnya TIDAK hilang.
2. Penyebab umum: `/etc/earnapp-agent/state` terhapus/rusak (mis. pasang ulang OS) padahal stasiun sudah terdaftar; token enroll lama tidak berlaku lagi untuk stasiun terdaftar.
3. Perbaikan: Detail STB -> **Izinkan enroll ulang**; di STB `sudo bash install.sh ... --reset-state` (atau `install-fleet.sh --reset-state` untuk host itu). Dalam < 2 menit STB tersambung, Audit mencatat enroll ulang, data lama stasiun tetap.
4. Pastikan sesudahnya `/etc/earnapp-agent/state` ada (mode 600, milik root) dan restart agen (`systemctl restart earnapp-agent`) tidak memicu enroll lagi.

## 14. Uji kering pemasangan armada
1. `hosts.txt` berisi 2-3 host uji (`nama-host[,station]`).
2. `bash agent/install-fleet.sh --hosts hosts.txt --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --dry-run`: rencana per host tercetak, token tampil `***`, tidak ada yang disalin/dijalankan di STB.
3. Cek arsitektur tiap STB (`uname -m`: `aarch64` -> biner arm64 bawaan; `armv7l` -> `--binary dist/earnapp-agent-linux-armv7`).
4. Jalankan tanpa `--dry-run` ke 1 host dulu, lalu sisanya (`--jobs` kecil); tabel akhir semua OK, STB muncul di dashboard.
5. `--reinstall` ke host yang sama: biner diperbarui, token per-STB dipertahankan (tidak ada enroll ulang di Audit); agen di-restart otomatis oleh `install.sh` (tanpa reboot) dan log host mencetak `earnapp-agent version now running: 0.3.0` (`journalctl -u earnapp-agent` menunjukkan `earnapp-agent 0.3.0 starting`).

## 15. Update 2: earning per jam, batas hari, idle per siklus
1. Setelah deploy, tunggu 2 checkpoint per jam: kartu "pendapatan hari ini" dan `earned24h` per STB naik dari 0; Detail STB menampilkan "Update terakhir HH:MM" (checkpoint terbaru, jendela menit 20-30 WIB).
2. Pengaturan: "Siklus idle" (3), "Batas hari (HH:MM)" (07:15), "Zona waktu" (Asia/Jakarta), jendela checkpoint 20/30 tampil dengan nilai bawaan. Nilai tidak valid (`7:5`, `Mars/X`, siklus 25, mulai >= akhir) ditolak dengan pesan; nilai valid tersimpan dan terbaca ulang setelah muat ulang.
3. Idle: STB yang earning-nya tidak naik N jam berurutan menjadi `idle` setelah N+1 checkpoint. STB dengan kurang dari N+1 checkpoint tidak pernah idle.
4. Withdraw (bila ada akun yang withdraw): Ikhtisar menampilkan "Withdraw terdeteksi" 7 hari sebagai info, pendapatan tidak negatif.
5. Ringkasan Telegram pukul 08.00 berjudul "Pendapatan kemarin (07:15-07:15)" dan angkanya hari yang sudah selesai (cocokkan dengan dashboard EarnApp).
6. Pergantian hari 07:15 WIB: "pendapatan hari ini" kembali mulai dari ~0 sesudah 07:15.

## 16. uuid baru (instal ulang EarnApp)
1. Di STB uji: instal ulang EarnApp (uuid baru lewat `earnapp showid`); dalam beberapa menit Detail STB menampilkan uuid baru tanpa enroll ulang; Audit mencatat `station_uuid_changed`; riwayat uuid menyimpan uuid lama.
2. Earning STB tetap berkesinambungan (jumlah selisih kedua uuid); uuid lama di dashboard EarnApp menjadi "tidak terpetakan" tanpa alert Telegram.
3. Konflik: pada uji, arahkan uuid STB B ke uuid milik STB A; laporan ditolak, Audit mencatat `station_uuid_conflict`, uuid A tidak berubah.

## 17. Mode perawatan
1. Detail STB: pilih menit (15-720, bawaan 60), klik **Perawatan**; badge "Perawatan" muncul di tabel dan Detail; Audit `maintenance_start`.
2. Matikan jaringan STB itu: tidak ada alert Telegram dan tidak ada perbaikan otomatis selama perawatan.
3. Klik **Akhiri perawatan** (Audit `maintenance_end`) saat STB masih mati: alert/perbaikan berjalan seperti kejadian baru.
4. Menit di luar 15-720 ditolak.
5. Batasan: status "ditahan" (suppressed) tidak disimpan saat server restart; `maintenance_until` tersimpan, tetapi episode yang sedang berjalan dievaluasi ulang setelah restart.

## 18. Hapus STB dan cabut agen
1. STB uji online: Detail STB -> **Hapus STB**; tombol hapus nonaktif sampai nama diketik persis; dialog menawarkan Perawatan 60 menit.
2. Centang **Cabut agen dari STB juga**: STB hilang dari dashboard; di STB layanan `earnapp-agent` tiada, `/usr/local/bin/earnapp-agent`, `/etc/earnapp-agent*`, `/var/lib/earnapp-agent` terhapus, EarnApp masih berjalan.
3. Tanpa centang: STB hilang dari dashboard, agen masih jalan; log agen `close 4403`, mencoba lagi tiap 10 menit (bukan membanjiri); Audit tetap memuat riwayat STB itu.
4. `sudo bash uninstall.sh --dry-run` mencetak rencana tanpa mengubah apa pun; `--yes` mencabut. `install-fleet.sh --hosts hosts.txt --uninstall --dry-run`, lalu tanpa `--dry-run`, mencabut massal.
5. Batasan diketahui: sesi terminal break-glass yang sudah terbuka tidak ditutup oleh penghapusan; preset `agent_uninstall` juga bisa dijalankan dari halaman Perintah tanpa menghapus STB dari dashboard.

## 19. Penutup
- Jalankan `npx vitest run --pool=forks` di `server/` (termasuk `test/e2e-go.test.ts`: agen Go sungguhan vs server, butuh Go), `go test ./...` di `agent/`, `npx vitest run` di `web/`: semua hijau. Di mesin dengan RAM kecil jalankan per berkas uji.
- Biner rilis: `bash agent/build.sh` (arm64 + armv7, tanpa kode palsu, mencetak sha256); bandingkan dengan `docs/RELEASE-CHECKSUMS.txt`.
- Pastikan tidak ada secret (cookie, token Telegram, token enroll) di log server.
