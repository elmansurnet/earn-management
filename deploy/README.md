# Deploy EarnApp Management (VPS 4 GB, aaPanel, Cloudflare, Tailscale)

> **Panduan utama untuk pemula: [`docs/PANDUAN-DEPLOYMENT.md`](../docs/PANDUAN-DEPLOYMENT.md)** (langkah demi langkah: aaPanel + Nginx/Apache, Docker, instalasi STB massal). Berkas ini adalah referensi teknis ringkas dan isinya sejalan dengan panduan itu. Reverse proxy Apache: `deploy/apache-aapanel.conf`. Instalasi banyak STB sekaligus: `agent/install-fleet.sh` (ringkasan teknisi: `docs/PANDUAN-STB.md`).

Arsitektur: server Node jalan di host sebagai service systemd; hanya Chrome (sesi login EarnApp/Google) yang jalan di Docker. aaPanel nginx mem-proxy domain publik (di belakang Cloudflare Access) ke server di `<TAILSCALE_IP>:3000`. STB (agent) terhubung lewat Tailscale, bukan lewat Cloudflare.

## 1. Swap 2 GB
```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h
```

## 2. User khusus, kode, build
```bash
sudo useradd --system --home /var/lib/earnapp-mgmt --create-home --shell /usr/sbin/nologin earnapp-mgmt
sudo git clone <URL-REPO> /opt/earnapp-management && cd /opt/earnapp-management
(cd server && sudo npm ci && sudo npm run build)
(cd web && sudo npm ci && sudo npm run build)
sudo chown -R root:root /opt/earnapp-management
```
**Konvensi root:** `/opt/earnapp-management` milik root, jadi setiap perintah yang menulis ke folder itu (`git clone`/`git pull`, `npm ci`, `npm run build`, `agent/build.sh`, `deploy/.env`) dijalankan dengan `sudo` (atau langsung sebagai root). Jangan `chown` folder ke user lain.
Butuh Node 20+ dan toolchain build untuk `better-sqlite3` (`build-essential python3`) bila tidak ada prebuilt.

## 3. File env server (`/etc/earnapp-mgmt.env`)
Buat hash password + secret TOTP (password diketik tersembunyi, minimal 12 karakter):
```bash
cd /opt/earnapp-management/server && node dist/cli/gen-auth.js
```
Output stdout: `ADMIN_PASSWORD_HASH=...` dan `TOTP_SECRET=...`; URI `otpauth://` (stderr) dipindai di aplikasi authenticator. Buat `APP_SECRET`: `openssl rand -hex 32`.

```bash
sudo install -m 600 -o root -g root /dev/null /etc/earnapp-mgmt.env
sudoedit /etc/earnapp-mgmt.env
```
Isi (tanpa tanda kutip):
```
ADMIN_PASSWORD_HASH=scrypt$16384$8$1$...
TOTP_SECRET=XXXXXXXXXXXXXXXX
APP_SECRET=<hex 64 karakter>
HOST=<TAILSCALE_IP>
PORT=3000
DB_PATH=/var/lib/earnapp-mgmt/earnapp.db
WEB_DIST=/opt/earnapp-management/web/dist
COOKIE_SECURE=1
TRUST_PROXY=1
TRUST_PROXY_HOPS=2
# opsional, CIDR IPv4 dikecualikan dari batas global gagal-login:
# LOGIN_ALLOWLIST_CIDRS=203.0.113.0/24
```
Server di-bind **hanya** ke IP Tailscale (`HOST=<TAILSCALE_IP>`, ganti dengan hasil `tailscale ip -4`; jangan 0.0.0.0 dan bukan IP publik). Agent STB terhubung langsung ke `ws://<TAILSCALE_IP>:3000/agent`; nginx aaPanel mem-proxy dashboard ke `http://<TAILSCALE_IP>:3000` (lokasi `/agent` di nginx opsional). Tailscale harus sudah aktif (bagian 5) sebelum service start.

### TRUST_PROXY_HOPS (penting)
Server mengambil IP klien dari `X-Forwarded-For` sebanyak N hop proxy tepercaya; pembatas login (rate limit gagal-login per IP) bergantung pada nilai ini.
- Hanya aaPanel nginx di depan Node (akses langsung ke VPS): `TRUST_PROXY_HOPS=1`.
- Cloudflare -> aaPanel nginx -> Node (setup ini): `TRUST_PROXY_HOPS=2` (hop 1 = nginx, hop 2 = edge Cloudflare; hasilnya IP klien asli).
- Nilai terlalu kecil: semua pengguna terlihat sebagai IP proxy (pembatas jadi global). Terlalu besar: penyerang bisa memalsukan IP lewat header `X-Forwarded-For` dan menghindari pembatas.
Uji: login gagal beberapa kali lalu lihat IP di log/halaman IP; harus IP publik Anda, bukan IP Cloudflare/127.0.0.1.

## 4. Service systemd
```bash
sudo cp deploy/earnapp-mgmt.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now earnapp-mgmt
journalctl -u earnapp-mgmt -f
```

## 5. Tailscale + Chrome (Docker)
```bash
curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up
sudo tailscale set --operator=earnapp-mgmt   # break-glass menjalankan `tailscale ssh` sebagai user earnapp-mgmt; tanpa ini CLI menolak user non-root
tailscale ip -4          # catat IP 100.x.y.z VPS
# WAJIB sebelum compose: izinkan bind ke IP Tailscale yang belum terpasang (lihat penjelasan di bawah)
sudo install -m 644 /opt/earnapp-management/deploy/99-earnapp-nonlocal-bind.conf /etc/sysctl.d/99-earnapp-nonlocal-bind.conf
sudo sysctl --system && sysctl net.ipv4.ip_nonlocal_bind   # harus: net.ipv4.ip_nonlocal_bind = 1
cd /opt/earnapp-management/deploy && sudo cp .env.example .env && sudo chmod 600 .env && sudo nano .env   # isi TAILSCALE_IP dan NOVNC_PASSWORD (acak panjang)
sudo docker compose up -d
```
- **Kenapa `net.ipv4.ip_nonlocal_bind=1` WAJIB:** noVNC dipublikasi di `${TAILSCALE_IP}:6080`. Saat VPS reboot, Docker sering start sebelum Tailscale memberi alamat `100.x`; Docker gagal dengan `cannot assign requested address`, dan `restart: unless-stopped` **tidak** mencoba lagi container yang gagal start. Hasilnya `earnapp-chrome` (dan CDP `127.0.0.1:9222`) tetap mati sampai dinyalakan manual. Dengan sysctl ini Docker boleh mengikat alamat yang belum ada; alamat itu aktif begitu Tailscale siap.
- Pengaman tambahan (disarankan): Docker menunggu Tailscale saat boot:
  ```bash
  sudo mkdir -p /etc/systemd/system/docker.service.d
  printf '[Unit]\nAfter=tailscaled.service\nWants=tailscaled.service\n' | sudo tee /etc/systemd/system/docker.service.d/10-after-tailscale.conf
  sudo systemctl daemon-reload
  ```
  (Tidak cukup sendirian: Tailscale bisa aktif sebelum IP-nya terpasang.)
- **Jika gagal:** setelah reboot `sudo docker compose ps` menunjukkan `earnapp-chrome` `Exited` = sysctl di atas belum terpasang. Pasang, lalu `cd /opt/earnapp-management/deploy && sudo docker compose up -d`.
- noVNC Chrome: `http://<TAILSCALE_IP>:6080` (hanya tailnet; login basic auth `NOVNC_USER`/`NOVNC_PASSWORD` dari `deploy/.env`, isi dengan nilai acak panjang, mis. `openssl rand -base64 24`).
- CDP hanya di `127.0.0.1:9222` host (tidak pernah dipublikasi ke luar). Di Settings isi `cdp_url` = `http://127.0.0.1:9222`, `session_provider` = `chrome-cdp`.
- Chrome butuh internet keluar, jadi memakai bridge default (bukan jaringan `internal`); CDP aman karena di-publish hanya ke loopback host.

### Membatasi akses CDP
VPS ini dipakai bersama website aaPanel lain. CDP di `127.0.0.1:9222` bisa dibuka oleh **proses apa pun** di host (mis. proses website yang dibobol) dan CDP memberi akses penuh ke cookie Google/EarnApp. Batasi dengan owner-match agar hanya user `earnapp-mgmt` (server) yang boleh tersambung:
```bash
sudo iptables -A OUTPUT -o lo -p tcp --dport 9222 -m owner ! --uid-owner earnapp-mgmt -j REJECT
sudo ip6tables -A OUTPUT -o lo -p tcp --dport 9222 -m owner ! --uid-owner earnapp-mgmt -j REJECT
# uji: sebagai user lain harus ditolak, sebagai earnapp-mgmt harus jalan
curl -s http://127.0.0.1:9222/json/version; sudo -u earnapp-mgmt curl -s http://127.0.0.1:9222/json/version
```
Pasang saat boot dengan unit systemd kecil, `/etc/systemd/system/cdp-owner-guard.service`:
```ini
[Unit]
Description=Restrict Chrome CDP (127.0.0.1:9222) to the earnapp-mgmt user
After=network-pre.target docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/iptables -A OUTPUT -o lo -p tcp --dport 9222 -m owner ! --uid-owner earnapp-mgmt -j REJECT
ExecStart=/usr/sbin/ip6tables -A OUTPUT -o lo -p tcp --dport 9222 -m owner ! --uid-owner earnapp-mgmt -j REJECT
ExecStop=/usr/sbin/iptables -D OUTPUT -o lo -p tcp --dport 9222 -m owner ! --uid-owner earnapp-mgmt -j REJECT
ExecStop=/usr/sbin/ip6tables -D OUTPUT -o lo -p tcp --dport 9222 -m owner ! --uid-owner earnapp-mgmt -j REJECT
[Install]
WantedBy=multi-user.target
```
`sudo systemctl daemon-reload && sudo systemctl enable --now cdp-owner-guard`. (nftables: `meta skuid != "earnapp-mgmt" tcp dport 9222 oif lo reject`.)

Versi image dipin (tidak ada `:latest`): isi `CHROME_IMAGE_TAG` dan `SOCAT_IMAGE_TAG` di `deploy/.env` dengan tag yang sudah dicek, sebaiknya beserta digest (`docker buildx imagetools inspect lscr.io/linuxserver/chromium` / `alpine/socat`); `docker compose` menolak jalan bila belum diisi. Perbarui tag dengan sengaja, bukan lewat `pull`.

Risiko yang diterima: root di VPS dan proses yang berjalan sebagai `earnapp-mgmt` tetap bisa memakai CDP; socat di dalam netns Chrome mendengarkan `0.0.0.0:9223` di jaringan bridge Docker (container lain di bridge yang sama bisa menjangkaunya; jangan menaruh container lain di jaringan compose ini). Aturan ini belum diuji di host Docker nyata.

### Login Google sekali lewat exit node rumah
Google sering menolak login dari IP datacenter. Sekali saja: di perangkat rumah jalankan `tailscale up --advertise-exit-node` dan setujui di admin Tailscale; di VPS `sudo tailscale set --exit-node=<nama-node-rumah>`; buka noVNC lewat Tailscale, login Google/EarnApp di Chrome; lalu lepas exit node: `sudo tailscale set --exit-node=`. (Hati-hati: saat exit node aktif, trafik VPS lewat rumah; pastikan SSH Anda lewat Tailscale atau pakai `--exit-node-allow-lan-access`.) Profil tersimpan di volume `chrome-profile`.

## 6. aaPanel reverse proxy
1. Website -> Add site (domain `mgmt.example.com`), aktifkan SSL.
2. Di konfigurasi nginx global/http aaPanel (atau di bagian atas file site di luar `server{}`) tambahkan (ganti `<TAILSCALE_IP>` dengan hasil `tailscale ip -4`): `upstream earnapp_mgmt { server <TAILSCALE_IP>:3000; }`.
3. Site -> Config: tempel isi `deploy/nginx-aapanel.conf` **di dalam blok `server{}`**, simpan, reload nginx. Jangan pakai fitur Reverse Proxy bawaan bersamaan (lokasi `/` bentrok).
4. Uji WebSocket: buka dashboard, halaman live harus tersambung.

## 7. Cloudflare
- DNS: record A `mgmt` -> IP VPS, status **Proxied** (awan oranye). SSL mode Full (strict).
- Network -> **WebSockets: On** (default aktif; pastikan).
- Zero Trust -> Access -> Applications -> Self-hosted untuk `mgmt.example.com`; policy Allow dengan Include `Emails` = email pemilik saja.
- Agent STB **tidak** lewat Cloudflare (Access akan menolak); mereka memakai Tailscale (bagian 8).

## 8. Menambah STB ke-N
1. Di STB (arm64, systemd) pasang Tailscale dan `tailscale up`.
2. Salin `agent/install.sh`, `agent/earnapp-agent.service`, dan biner `earnapp-agent-linux-arm64` ke satu folder di STB.
3. Enroll token **dipilih sendiri oleh pemilik** (string acak >= 16 karakter, mis. `openssl rand -base64 24`), diisi di halaman **Settings** (hanya bisa ditulis, tidak bisa dibaca lagi) dan disimpan pemilik. Token ini hanya dipakai untuk pendaftaran pertama: saat `hello` pertama server membalas token per-STB acak, agent menyimpannya di `/etc/earnapp-agent/state` (mode 600) dan memakainya seterusnya; enroll token tidak lagi berlaku untuk STB yang sudah terdaftar. Untuk memasang ulang STB yang sudah terdaftar (token hilang / ganti kartu SD), tekan **Izinkan enroll ulang** di halaman Detail STB dulu, lalu jalankan installer lagi dengan `--reset-state` (tanpa opsi itu, memasang ulang agent MEMPERTAHANKAN token per-STB lama, jadi pembaruan biner tidak perlu enroll ulang).
4. Jalankan (cek dulu dengan `--dry-run`):
```bash
echo "<ENROLL_TOKEN>" > token.txt && chmod 600 token.txt     # --token terlihat di ps/riwayat shell; lebih aman pakai --token-file
sudo bash install.sh --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --station stb-N
shred -u token.txt   # setelah selesai
```
Untuk BANYAK STB sekaligus pakai `agent/install-fleet.sh --hosts hosts.txt --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --dry-run` (hilangkan `--dry-run` untuk memasang). `--station` hanya `A-Za-z0-9._-` (1-64 karakter). Skrip menulis `/etc/earnapp-agent.env` (mode 600), memasang biner ke `/usr/local/bin/earnapp-agent`, lalu `systemctl enable --now earnapp-agent` dan `systemctl restart earnapp-agent` (reinstall/pembaruan langsung berlaku tanpa reboot) dan mencetak `earnapp-agent version now running: <versi>`. Cek: `systemctl status earnapp-agent`; STB muncul di dashboard.

## 9. Firewall (ufw)
```bash
# aturan IPv6 Cloudflare hanya berlaku bila IPv6 aktif: set IPV6=yes di /etc/default/ufw (lalu `sudo ufw disable && sudo ufw enable` bila ufw sudah aktif)
sudo sed -i 's/^IPV6=.*/IPV6=yes/' /etc/default/ufw
sudo ufw default deny incoming
sudo ufw allow 22/tcp
# 80/443 HANYA dari IP Cloudflare (tanpa ini, akses langsung ke IP VPS melewati Cloudflare Access
# dan penyerang bisa memalsukan satu entri X-Forwarded-For):
for cidr in $(curl -fsS https://www.cloudflare.com/ips-v4; echo; curl -fsS https://www.cloudflare.com/ips-v6); do
  sudo ufw allow from "$cidr" to any port 80,443 proto tcp
done
# dashboard (agent) dan noVNC hanya dari tailnet, port spesifik saja:
sudo ufw allow in on tailscale0 to any port 3000 proto tcp
sudo ufw allow in on tailscale0 to any port 6080 proto tcp
sudo ufw enable
```
Daftar IP Cloudflare berubah sesekali: ulangi loop di atas secara berkala (mis. bulanan via cron) dan hapus aturan lama bila perlu. Tambahan/alternatif: aktifkan **Authenticated Origin Pulls** (Cloudflare -> SSL/TLS -> Origin Server), unduh sertifikat CA Cloudflare `origin-pull-ca.pem` dari dokumentasi resmi (https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/), simpan di VPS sebagai `/etc/nginx/cloudflare-origin-pull-ca.pem` (readable oleh nginx), lalu di `server{}` aaPanel:
```nginx
ssl_client_certificate /etc/nginx/cloudflare-origin-pull-ca.pem;
ssl_verify_client on;
```
Batasi akses tailnet dengan Tailscale ACL: hanya perangkat pemilik dan STB ber-tag `tag:stb` yang boleh ke VPS port 3000; hanya perangkat pemilik ke port 6080.
Catatan: port Docker yang dipublikasi melewati ufw, itulah sebabnya compose hanya mengikat ke `127.0.0.1` dan IP Tailscale.

## 10. Backup & restore SQLite
```bash
# perlu CLI sqlite3: sudo apt install sqlite3
sudo -u earnapp-mgmt sqlite3 /var/lib/earnapp-mgmt/earnapp.db ".backup '/var/lib/earnapp-mgmt/backup-$(date +%F).db'"
```
Jadwalkan via cron/aaPanel, salin file backup keluar VPS. Restore:
```bash
sudo systemctl stop earnapp-mgmt
sudo cp backup-YYYY-MM-DD.db /var/lib/earnapp-mgmt/earnapp.db
sudo chown earnapp-mgmt:earnapp-mgmt /var/lib/earnapp-mgmt/earnapp.db
sudo rm -f /var/lib/earnapp-mgmt/earnapp.db-wal /var/lib/earnapp-mgmt/earnapp.db-shm
sudo systemctl start earnapp-mgmt
```

## 11. Update
```bash
cd /opt/earnapp-management && sudo git pull
(cd server && sudo npm ci && sudo npm run build) && (cd web && sudo npm ci && sudo npm run build)
sudo systemctl restart earnapp-mgmt
cd deploy && sudo docker compose pull && sudo docker compose up -d     # bila perlu update Chrome: ubah dulu CHROME_IMAGE_TAG di deploy/.env
```
Jalankan `bash deploy/check.sh` setelah mengubah berkas deploy.

## 12. Checklist keamanan
- [ ] CDP hanya `127.0.0.1:9222` (`docker compose ps`, `ss -ltnp | grep 9222`) dan dibatasi ke user `earnapp-mgmt` dengan owner-match (bagian "Membatasi akses CDP"; `systemctl status cdp-owner-guard`).
- [ ] Risiko yang diterima: root/`earnapp-mgmt` di VPS tetap bisa memakai CDP; socat mendengarkan di bridge Docker; image dipin lewat `CHROME_IMAGE_TAG`/`SOCAT_IMAGE_TAG`.
- [ ] noVNC hanya lewat IP Tailscale port 6080 dengan password (`NOVNC_PASSWORD`); server `HOST=<TAILSCALE_IP>`, port 80/443 hanya dari IP Cloudflare, ACL Tailscale membatasi akses.
- [ ] `COOKIE_SECURE=1`, situs hanya HTTPS, Cloudflare Access hanya email pemilik.
- [ ] `TRUST_PROXY_HOPS=2` terverifikasi (IP klien asli di log).
- [ ] `/etc/earnapp-mgmt.env` dan `/etc/earnapp-agent.env` mode 600; tidak ada secret di repo.
- [ ] `LOGIN_ALLOWLIST_CIDRS` (opsional) hanya bila IP rumah/kantor statis.
- [ ] Backup SQLite terjadwal dan pernah diuji restore.
- [ ] Setelah reboot VPS: `sudo docker compose ps` menunjukkan `earnapp-chrome` `Up` (butuh `net.ipv4.ip_nonlocal_bind=1`, bagian 5); bila `Exited`: `sudo docker compose up -d`.
- [ ] Trade-off sadar: `tailscale set --operator=earnapp-mgmt` memberi user server hak mengendalikan tailscale (dibutuhkan break-glass); jaga akses user itu dan batasi dengan Tailscale ACL.
