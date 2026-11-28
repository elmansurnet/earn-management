# Panduan Teknisi: pasang agen di STB (1 halaman)

Panduan lengkap: `docs/PANDUAN-DEPLOYMENT.md` bagian 11. Ganti `<...>` dengan nilai Anda; jangan menempel rahasia ke chat.

**Sebelum mulai (per STB):** Armbian arm64 + systemd, Tailscale aktif, EarnApp jalan (`sudo earnapp showid` mengeluarkan uuid), `wifiid-stb` terpasang (`ls /usr/local/bin/wifiid-stb`). Go TIDAK perlu di STB.

**Skrip yang sudah ada (jangan diulang buta):** `install-wifiid-stb.sh` (sekali per STB) lalu `stb-net-setup migrate` -> `identity <nama>` -> `check`. `migrate/identity/rollback` mengubah jaringan: jangan dijalankan ulang tanpa alasan.

1. **Bangun biner** (PC/VPS dengan Go), dari folder `agent/`:
   `GOOS=linux GOARCH=arm64 go build -o dist/earnapp-agent-linux-arm64 ./cmd/agent` lalu pindahkan ke `dist/` di akar repo.
2. **Satu STB:** salin `install.sh`, `earnapp-agent.service`, biner ke STB, lalu
   `sudo bash install.sh --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --station <NAMA>` (token: `chmod 600`, hapus sesudahnya; `--dry-run` untuk uji; `--skip-if-installed` untuk melewati yang sudah terpasang).
3. **Banyak STB:** `hosts.txt` berisi `nama-host[,station]` per baris, lalu
   `bash agent/install-fleet.sh --hosts hosts.txt --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --dry-run` (cek rencana; token tampil `***`), ulangi tanpa `--dry-run`. Opsi: `--jobs N` (maks. 10), `--user`, `--tailscale`, `--timeout`, `--reinstall`. Hasil: tabel OK/GAGAL per STB.
4. **Cek:** STB muncul di dashboard < 2 menit; `systemctl status earnapp-agent`; uuid `earnapp showid` cocok dengan perangkat EarnApp.
5. **Enroll:** token enroll dipilih pemilik di Pengaturan, dipakai sekali; token per-STB tersimpan di `/etc/earnapp-agent/state`. Pasang ulang STB terdaftar: **Izinkan enroll ulang** di Detail STB dulu.

**Preset berisiko:** `bk_switch` (high: pindah ke Wi-Fi backup 10 menit, koneksi bisa putus sesaat; kembali dengan `bk_primary`), `wifiid_renew_ip` (caution: 1-4 menit, ganti IP publik, gagal bila di Wi-Fi backup; satu STB per kali), `reboot` (high).

**Lencana:** biru Backup Wi-Fi = pakai Wi-Fi cadangan (info, bukan gangguan); kuning Failover; abu Tethering USB; tanpa lencana = jalur utama.

**Masalah umum:** `Permission denied (publickey)` -> pasang kunci SSH atau `--tailscale`; `token file ... readable` -> `chmod 600`; peringatan `wifiid-stb not found` -> jalankan `install-wifiid-stb.sh`; agen ditolak 4401 -> enroll ulang dari dashboard.

Checksum biner (isi setelah build): `sha256sum dist/earnapp-agent-linux-arm64` -> `<CHECKSUM>`.
