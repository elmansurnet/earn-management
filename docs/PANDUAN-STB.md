# Panduan Teknisi: pasang agen di STB (1 halaman)

Panduan lengkap: `docs/PANDUAN-DEPLOYMENT.md` bagian 11. Ganti `<...>` dengan nilai Anda; jangan menempel rahasia ke chat.

**Sebelum mulai (per STB):** Armbian arm64 + systemd di eMMC, EarnApp jalan (`sudo earnapp showid` mengeluarkan uuid), `wifiid-stb` terpasang (`ls /usr/local/bin/wifiid-stb`). Go TIDAK perlu di STB.

**Urutan STB baru (jangan dibalik):** pasang ke eMMC dan boot -> `stb-net-setup migrate` -> `stb-net-setup identity <nama>` + `reboot` (menghapus state Tailscale, kunci SSH, hostname) -> `tailscale up --hostname <nama>` -> `install-wifiid-stb.sh` -> EarnApp -> agen. `migrate/identity/rollback` mengubah jaringan: jangan dijalankan ulang tanpa alasan. Setelah `identity`/pasang ulang: `ssh-keygen -R <host>` di mesin pemasang, kalau tidak muncul `Host key verification failed`.

1. **Bangun biner** (PC/VPS dengan Go, bash): `bash agent/build.sh` -> `dist/earnapp-agent-linux-arm64` (bawaan) dan `dist/earnapp-agent-linux-armv7` (cadangan), plus baris sha256. Cek arsitektur STB dengan `uname -m`: `aarch64` -> arm64 (normal untuk HG680-P/S905X Armbian); `armv7l` -> userland 32-bit, salin biner armv7 dan pakai `install.sh ... --binary ./earnapp-agent-linux-armv7` (armada: `install-fleet.sh ... --binary dist/earnapp-agent-linux-armv7`).
2. **Satu STB:** salin `install.sh`, `earnapp-agent.service`, biner ke STB, lalu
   `sudo bash install.sh --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --station <NAMA>` (token: `chmod 600`, hapus sesudahnya; `--dry-run` untuk uji; `--skip-if-installed` melewati yang sudah terpasang; `--reset-state` menghapus token per-STB agar mendaftar ulang).
3. **Banyak STB:** `hosts.txt` berisi `nama-host[,station]` per baris, lalu
   `bash agent/install-fleet.sh --hosts hosts.txt --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --dry-run` (cek rencana; token tampil `***`), ulangi tanpa `--dry-run`. Opsi: `--jobs N` (maks. 10), `--user`, `--tailscale`, `--password-file FILE` atau `--ask-password` (login root dengan PASSWORD yang sama di semua STB; hanya `--user root`, tidak bersama `--tailscale`; butuh OpenSSH 8.4+ dan `PermitRootLogin yes` + `PasswordAuthentication yes` di STB), `--timeout`, `--reinstall` (pembaruan biner; token per-STB dipertahankan, tanpa enroll ulang), `--reset-state`. Bila ada GAGAL, 8 baris log host dicetak dan folder log disimpan. Hasil: tabel OK/GAGAL per STB.
4. **Cek:** STB muncul di dashboard < 2 menit; `systemctl status earnapp-agent`; uuid `earnapp showid` cocok dengan perangkat EarnApp.
5. **Enroll:** token enroll dipilih pemilik di Pengaturan, dipakai sekali; token per-STB tersimpan di `/etc/earnapp-agent/state`. Pendaftaran ulang sengaja: **Izinkan enroll ulang** di Detail STB, lalu installer dengan `--reset-state`. Preset `update_agent` hanya menjalankan `/etc/earnapp-agent/update.sh` bila ada (untuk mahir); pembaruan rutin pakai `install-fleet.sh --reinstall`: `install.sh` me-restart agen otomatis (versi baru langsung jalan, tanpa reboot) dan mencetak `earnapp-agent version now running: <versi>` (harus `0.2.1`).

**Preset berisiko:** `bk_switch` (high: pindah ke Wi-Fi backup 10 menit, koneksi bisa putus sesaat; kembali dengan `bk_primary`), `wifiid_check_vouchers` (caution: cek harian; diam bila sudah dicek hari ini; mode rotasi otomatis bisa mengaktifkan voucher berikutnya dan mengirim Telegram), `wifiid_renew_ip` (caution: 1-4 menit, ganti IP publik, gagal bila di Wi-Fi backup; satu STB per kali), `reboot` (high).

**Lencana:** biru Backup Wi-Fi = pakai Wi-Fi cadangan (info, bukan gangguan); kuning Failover; abu Tethering USB; tanpa lencana = jalur utama.

**Masalah umum:** `Permission denied (publickey)` -> pasang kunci SSH, pakai `--tailscale`, atau `--password-file`/`--ask-password` bila STB login dengan password; `token file ... readable` -> `chmod 600`; peringatan `wifiid-stb not found` -> jalankan `install-wifiid-stb.sh`; agen ditolak 4401 -> enroll ulang dari dashboard.

Checksum biner v0.2.1 (`sha256sum dist/earnapp-agent-linux-*`, detail build di `docs/RELEASE-CHECKSUMS.txt`):
- `earnapp-agent-linux-arm64`: `1454b94f7c08aa10b7ab5e1592f06b99c56826c92dd36573a064c54e620beef2`
- `earnapp-agent-linux-armv7`: `9ff430311ded9f3bfcd3dd04012444a35a06509449a9c51578931eedee2ee4be`
