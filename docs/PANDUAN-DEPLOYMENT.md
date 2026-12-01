# Panduan Deployment EarnApp Management untuk Pemula

Panduan ini untuk Anda yang **belum pernah** mengatur server, Nginx, Apache, atau Docker. Ikuti nomor langkahnya berurutan. Setiap perintah ada di kotak kode, didahului satu kalimat "apa fungsinya", lalu **hasil yang benar** dan kotak **Jika gagal**.

Panduan ini adalah panduan utama. Berkas teknis ringkas `deploy/README.md` tetap ada sebagai referensi cepat dan isinya sejalan dengan panduan ini. Ringkasan satu halaman untuk teknisi yang hanya memasang STB ada di `docs/PANDUAN-STB.md`.

> **Konvensi perintah:** semua perintah di panduan ini ditulis dengan `sudo`. Jika Anda login sebagai `root` (prompt `#`), `sudo` boleh dihilangkan; jika memakai user biasa, biarkan `sudo`. **Folder kode `/opt/earnapp-management` milik root**, jadi semua perintah yang menulis ke sana (`git clone`/`git pull`, `npm ci`, `npm run build`, `agent/build.sh`, `cp .env.example .env`) **selalu** ditulis dengan `sudo` (lihat 4.2). Perintah yang hanya membaca (mis. `tailscale ip -4`, `sysctl ...`) boleh tanpa `sudo`.

> Tanda `<...>` (mis. `<DOMAIN>`, `<TAILSCALE_IP>`) berarti: **ganti seluruh tanda itu** dengan nilai Anda sendiri, tanpa kurung sudut. Jangan pernah menempelkan rahasia asli ke chat, screenshot, atau repositori.

## Daftar isi
1. Gambaran besar
2. Persiapan dan daftar nilai yang harus dicatat
3. Menyiapkan VPS (update, swap, user, firewall)
4. Memasang Node.js, membangun server dan web
5. File env dan `gen-auth`
6. Menjalankan server dengan systemd
7. Reverse proxy: Bagian A aaPanel + Nginx, Bagian B aaPanel + Apache, Bagian C tanpa aaPanel
8. Cloudflare: DNS, SSL, WebSocket, Access, hanya IP Cloudflare
9. Docker: Chrome untuk sesi EarnApp (login Google sekali)
10. Login pertama ke web (TOTP) dan enroll token
11. Instalasi skrip dan agen di setiap STB
12. Uji akhir, pemecahan masalah, pembaruan, backup, glosarium

---

## 1. Gambaran besar

Sistem ini punya tiga bagian:

- **Server + dashboard** (program Node.js) di sebuah **VPS**. VPS = komputer sewaan yang menyala terus di internet; Anda mengendalikannya lewat teks (SSH).
- **Agen** di setiap STB (kotak Armbian di rumah/lokasi). Agen mengirim data (CPU, suhu, IP, jaringan) ke server dan menjalankan perintah dari dashboard.
- **Chrome di Docker** di VPS yang sama, tempat akun Google/EarnApp login sekali supaya server bisa membaca pendapatan.

Istilah yang dipakai di sini:

- **Tailscale**: jaringan pribadi (VPN) antar perangkat Anda. Tiap perangkat dapat alamat `100.x.y.z`. STB bicara ke VPS lewat jaringan ini, bukan lewat internet umum.
- **Reverse proxy**: program (Nginx/Apache) di depan server Node. Ia menerima pengunjung di `https://<DOMAIN>` lalu meneruskan ke server Node di belakang.
- **WebSocket**: sambungan dua arah yang tetap terbuka. Dashboard live dan terminal memakainya, jadi reverse proxy harus diatur khusus.
- **Cloudflare**: layanan di depan domain Anda yang menyembunyikan IP VPS dan bisa menambah gerbang login (**Cloudflare Access**).

```
 Browser Anda                                                      STB (banyak)
     |  https                                                      agen + EarnApp
     v                                                                  |
 +-----------+   https   +---------------------------+   Tailscale      |
 | Cloudflare| --------> | VPS                       | <----------------+
 | (+Access) |           |  Nginx / Apache (80/443)  |   ws://<TAILSCALE_IP>:3000/agent
 +-----------+           |     |  proxy              |
                         |     v                     |
                         |  Server Node  <TAILSCALE_IP>:3000   (HOST=<TAILSCALE_IP>)
                         |     |  CDP  127.0.0.1:9222
                         |     v                     |
                         |  Docker: Chrome (noVNC <TAILSCALE_IP>:6080, hanya tailnet)
                         +---------------------------+
```

Aturan emas keamanan (jangan dilanggar):
1. Server Node hanya mendengarkan di **IP Tailscale** VPS, tidak pernah di seluruh antarmuka (jangan isi `0.0.0.0`).
2. Port 80/443 hanya boleh dari IP Cloudflare.
3. Port 3000 (agen/dashboard) dan 6080 (noVNC) hanya dari jaringan Tailscale.
4. CDP (kendali Chrome) hanya di `127.0.0.1:9222`.

---

## 2. Persiapan dan daftar nilai yang harus dicatat

Yang perlu Anda siapkan sebelum mulai:

| Kebutuhan | Keterangan |
|---|---|
| VPS | Debian 12/13 atau Ubuntu 22.04/24.04, RAM 4 GB, akses root/sudo |
| **Domain** | mis. `mgmt.example.com`, dikelola di Cloudflare. **DNS** = buku telepon internet yang menerjemahkan nama domain ke IP |
| Akun Cloudflare | gratis cukup |
| Akun Tailscale | https://login.tailscale.com (gratis) |
| Aplikasi authenticator | Google Authenticator/Aegis/dll untuk **TOTP** (kode 6 digit yang berganti tiap 30 detik) |
| Akun Google yang terdaftar di EarnApp | dipakai login sekali di langkah 9 |

### Daftar nilai yang harus dicatat

Siapkan satu catatan (pengelola kata sandi, bukan chat). Isi kolom "Nilai Anda" saat ditemukan.

| Nilai | Dari mana | Dipakai di | Nilai Anda |
|---|---|---|---|
| `<DOMAIN>` | domain Anda | reverse proxy, Cloudflare | |
| `<IP_PUBLIK_VPS>` | panel VPS | DNS Cloudflare | |
| `<TAILSCALE_IP>` (IP Tailscale VPS) | `tailscale ip -4` (langkah 3) | `HOST=`, `deploy/.env`, proxy, STB | |
| `<PASSWORD_ADMIN>` (min. 12 karakter) | Anda pilih | login web (`gen-auth`) | |
| `<TOTP_SECRET>` | keluaran `gen-auth` | `/etc/earnapp-mgmt.env`, authenticator | |
| `<APP_SECRET>` | `openssl rand -hex 32` | `/etc/earnapp-mgmt.env` | |
| `<NOVNC_PASSWORD>` | `openssl rand -base64 24` | `deploy/.env` | |
| `<ENROLL_TOKEN>` (min. 16 karakter) | Anda pilih | halaman Pengaturan, instalasi STB | |
| `<VERSI_CHROME>`, `<VERSI_SOCAT>` | tag image yang Anda cek | `deploy/.env` | |
| Daftar STB (`nama-host[,station]`) | Tailscale admin | `install-fleet.sh` | |

---

## 3. Menyiapkan VPS (update, swap, user, firewall)

**3.1 Masuk ke VPS lewat SSH.** **SSH** = cara masuk ke komputer jarak jauh lewat teks. Dari PC (Windows: PowerShell; Mac/Linux: Terminal):

```bash
ssh root@<IP_PUBLIK_VPS>
```
Hasil yang benar: muncul prompt `root@...#` (atau nama user Anda).

> **Jika gagal:** `Connection timed out` = IP salah atau port 22 ditutup di panel VPS; `Permission denied` = password/kunci salah.

**3.2 Perbarui sistem.** Mengunduh dan memasang pembaruan keamanan.
```bash
sudo apt update && sudo apt -y upgrade
sudo apt install -y curl git ufw sqlite3 build-essential python3 openssl
```
Hasil yang benar: berakhir tanpa tulisan `E:` (error).

**3.3 Buat swap 2 GB.** Swap = "RAM cadangan" di disk supaya VPS 4 GB tidak kehabisan memori saat build.
```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h
```
Hasil yang benar: baris `Swap:` menunjukkan sekitar `2.0Gi`. Jika gagal: `fallocate failed` pada beberapa VPS, pakai `sudo dd if=/dev/zero of=/swapfile bs=1M count=2048`.

**3.4 Pasang Tailscale di VPS.** Menghubungkan VPS ke jaringan pribadi Anda.
```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```
Perintah kedua mencetak sebuah tautan; buka di browser dan login Tailscale.
```bash
sudo tailscale set --operator=earnapp-mgmt
tailscale ip -4
```
Baris pertama memberi user server hak mengendalikan Tailscale (dibutuhkan jalur darurat). Baris kedua mencetak IP Tailscale VPS: **catat sebagai `<TAILSCALE_IP>`**. (Jika user `earnapp-mgmt` belum ada, jalankan 3.5 dulu lalu kembali ke baris ini.)

Hasil yang benar: angka seperti `100.101.102.103`.

> **Jika gagal:** `command not found` = skrip pemasang belum selesai, ulangi baris pertama. Cek akun Tailscale di https://login.tailscale.com/admin/machines: VPS harus muncul.

**3.5 Buat user khusus untuk server.** Server tidak boleh jalan sebagai root.
```bash
sudo useradd --system --home /var/lib/earnapp-mgmt --create-home --shell /usr/sbin/nologin earnapp-mgmt
```
Hasil yang benar: tanpa pesan. (Jika "already exists", abaikan.)

**3.6 Firewall (ufw).** Firewall = penjaga pintu; hanya port yang diizinkan yang bisa dimasuki. Aturan 80/443 **hanya dari IP Cloudflare**, port 3000 dan 6080 **hanya dari jaringan Tailscale**.

> Bahaya terkunci: pastikan baris `allow 22` ada sebelum `ufw enable`, atau Anda terputus dari VPS.

```bash
sudo sed -i 's/^IPV6=.*/IPV6=yes/' /etc/default/ufw
sudo ufw default deny incoming
sudo ufw allow 22/tcp
for cidr in $(curl -fsS https://www.cloudflare.com/ips-v4; echo; curl -fsS https://www.cloudflare.com/ips-v6); do
  sudo ufw allow from "$cidr" to any port 80,443 proto tcp
done
sudo ufw allow in on tailscale0 to any port 3000 proto tcp
sudo ufw allow in on tailscale0 to any port 6080 proto tcp
sudo ufw enable
sudo ufw status numbered
```
`ufw enable` bertanya `Command may disrupt existing ssh connections. Proceed with operation (y|n)?`: ketik `y` lalu Enter. **Sebelum** `ufw enable`, izinkan juga (a) port SSH Anda bila bukan 22 (`sudo ufw allow <PORT_SSH>/tcp`) dan (b) port panel aaPanel bila Anda mengakses panel dari luar (lihat nomor port di aaPanel -> Settings; izinkan hanya dari IP Anda: `sudo ufw allow from <IP_RUMAH_ANDA> to any port <PORT_PANEL> proto tcp`), kalau tidak Anda terkunci dari VPS/panel.
Hasil yang benar: daftar aturan berisi 22, banyak baris 80,443 dari IP Cloudflare, dan 3000/6080 di `tailscale0`.

> **Jika gagal:** loop tidak mengeluarkan apa pun = `curl` gagal (cek internet VPS). Daftar IP Cloudflare berubah sesekali: ulangi loop itu tiap beberapa bulan. Catatan: port yang dipublikasi Docker bisa melewati ufw, itu sebabnya `docker-compose.yml` hanya mengikat ke `127.0.0.1` dan IP Tailscale.

---

## 4. Memasang Node.js, membangun server dan web

**4.1 Pasang Node.js 22.12 atau lebih baru.** Node.js = mesin yang menjalankan server. (Node 20 sudah tidak didukung; alat build web dan tes membutuhkan Node >= 22.12.)
```bash
node -v
```
Cek `node -v` di VPS: jika menampilkan `v22.12.0` atau lebih tinggi, lewati ke 4.2. Bila lebih rendah dari 22.12 (atau tidak ada), perbarui Node dulu sebelum `npm ci`:
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v
```
Hasil yang benar: `v22.12.0` atau lebih baru. (aaPanel: App Store -> Node.js version manager juga boleh, asal `node -v` di terminal >= 22.12.)

**4.2 Unduh kode dan build.** Build = mengubah kode sumber menjadi program siap jalan.

> **Aturan root di panduan ini:** folder `/opt/earnapp-management` **milik root** (supaya kode tidak bisa diubah user lain). Karena itu **setiap perintah yang menulis ke folder itu diawali `sudo`** (`git clone`/`git pull`, `npm ci`, `npm run build`, `agent/build.sh`, membuat/mengubah `deploy/.env`). Jika Anda login sebagai root, `sudo` boleh dihilangkan. Jangan `chown` folder ke user lain.

```bash
sudo git clone <URL_REPO> /opt/earnapp-management
cd /opt/earnapp-management
(cd server && sudo npm ci && sudo npm run build)
(cd web && sudo npm ci && sudo npm run build)
```
Hasil yang benar: tidak ada `ERR!`, dan folder `server/dist` serta `web/dist` ada (`ls server/dist web/dist`).

> **Jika gagal:** `better-sqlite3` gagal dibangun = pastikan `build-essential python3` terpasang (3.2). Kehabisan memori = pastikan swap aktif (3.3).

```bash
sudo chown -R root:root /opt/earnapp-management
```
Mengunci kode supaya hanya root yang bisa mengubah.

---

## 5. File env dan `gen-auth`

**File env** = berkas pengaturan yang dibaca server saat start; menyimpan rahasia, jadi izinnya ketat.

**5.1 Buat hash password dan TOTP.** Alat `gen-auth` meminta password (diketik tersembunyi) lalu mencetak nilai untuk file env.
```bash
cd /opt/earnapp-management/server && node dist/cli/gen-auth.js
```
Hasil yang benar: stdout `ADMIN_PASSWORD_HASH=scrypt$...` dan `TOTP_SECRET=...`; di stderr ada tautan `otpauth://...`. Catat `<TOTP_SECRET>` dan tambahkan ke aplikasi authenticator (`gen-auth` mencetak URI teks `otpauth://...`, **bukan** gambar QR: ketik `<TOTP_SECRET>` secara manual di aplikasi authenticator, pilih "masukkan kunci setup"; atau, bila `qrencode` terpasang, `qrencode -t ansiutf8 '<URI_OTPAUTH>'` menampilkan QR di terminal).

> **Jika gagal:** `password must be at least 12 characters` = pakai password minimal 12 karakter. `Cannot find module` = ulangi build 4.2.

**5.2 Buat `APP_SECRET`.**
```bash
openssl rand -hex 32
```
Hasil yang benar: 64 karakter heksadesimal. Catat sebagai `<APP_SECRET>`.

**5.3 Buat berkas env dengan izin 600 lalu isi.** Izin 600 = hanya root yang bisa membaca.
```bash
sudo install -m 600 -o root -g root /dev/null /etc/earnapp-mgmt.env
sudoedit /etc/earnapp-mgmt.env
```
Isi (tanpa tanda kutip; ganti semua `<...>`):

<!-- env-server:start -->
```
ADMIN_PASSWORD_HASH=<HASH_DARI_GEN_AUTH>
TOTP_SECRET=<TOTP_SECRET>
APP_SECRET=<APP_SECRET>
HOST=<TAILSCALE_IP>
PORT=3000
DB_PATH=/var/lib/earnapp-mgmt/earnapp.db
WEB_DIST=/opt/earnapp-management/web/dist
COOKIE_SECURE=1
TRUST_PROXY=1
TRUST_PROXY_HOPS=2
# opsional, CIDR IPv4 yang dikecualikan dari batas global gagal-login:
# LOGIN_ALLOWLIST_CIDRS=203.0.113.0/24
```
<!-- env-server:end -->

Penjelasan:
- `HOST=<TAILSCALE_IP>`: server hanya dapat dijangkau lewat Tailscale (hasil `tailscale ip -4`). Jangan isi `0.0.0.0` dan jangan IP publik.
- `COOKIE_SECURE=1`: cookie login hanya lewat HTTPS.
- `TRUST_PROXY=1` dan `TRUST_PROXY_HOPS`: berapa lapis proxy tepercaya di depan server. Urutan Cloudflare -> Nginx/Apache -> Node = `2`. Hanya Nginx/Apache di depan = `1`. Terlalu kecil: semua pengguna tampak satu IP; terlalu besar: penyerang bisa memalsukan IP dan menghindari pembatas login.

Hasil yang benar: `sudo ls -l /etc/earnapp-mgmt.env` menunjukkan `-rw-------`.

---

## 6. Menjalankan server dengan systemd

**systemd** = pengelola layanan Linux: menyalakan program saat boot dan menghidupkan ulang bila mati.

```bash
cd /opt/earnapp-management
sudo cp deploy/earnapp-mgmt.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now earnapp-mgmt
sudo systemctl status earnapp-mgmt --no-pager
```
Hasil yang benar: `Active: active (running)`.

Uji dari VPS sendiri:
```bash
curl -s -o /dev/null -w '%{http_code}\n' http://<TAILSCALE_IP>:3000/
```
Hasil yang benar: `200` (halaman login) atau `401`/`302`.

> **Jika gagal:** lihat alasannya dengan `journalctl -u earnapp-mgmt -n 50 --no-pager`.
> - `missing required environment variable` = ada nilai kosong di `/etc/earnapp-mgmt.env`.
> - `EADDRNOTAVAIL` = `HOST` bukan IP Tailscale VPS, atau Tailscale belum aktif (`tailscale ip -4`).
> - `permission denied` ke database = `sudo chown -R earnapp-mgmt:earnapp-mgmt /var/lib/earnapp-mgmt`.

---

## 7. Reverse proxy

Tujuan: pengunjung membuka `https://<DOMAIN>` dan diteruskan ke `http://<TAILSCALE_IP>:3000`, **termasuk WebSocket**. Pilih **satu** bagian sesuai server Anda:

- Bagian A: aaPanel + Nginx (paling umum)
- Bagian B: aaPanel + Apache
- Bagian C: Nginx atau Apache tanpa aaPanel

Aturan umum (semua bagian): jalur `/live`, `/terminal/`, `/breakglass/` (dan `/agent`, opsional) harus meneruskan header WebSocket `Upgrade`; batas waktu tunggu minimal 3600 detik; `/api/commands` tidak boleh di-buffer; teruskan `Host` dan `X-Forwarded-For`/`X-Forwarded-Proto`. Berkas yang sudah benar disediakan: `deploy/nginx-aapanel.conf` dan `deploy/apache-aapanel.conf`.

> Agen STB **tidak** lewat proxy ini: mereka langsung ke `ws://<TAILSCALE_IP>:3000/agent` lewat Tailscale.

### Bagian A: aaPanel + Nginx

**Versi klik demi klik** (tampilan dan nama menu aaPanel bisa berbeda antar versi; cari menu yang paling mirip):

1. Buka aaPanel di browser, masuk.
2. Menu kiri **Website** -> tombol **Add site**.
3. Isi **Domain** = `<DOMAIN>`. Pilih **PHP version** = *Pure static* (tanpa PHP). Database: tidak perlu. Klik **Submit**.
4. Pada daftar situs, klik nama situs `<DOMAIN>` -> tab **SSL**. Pilih tab **Other certificate** (atau **Let's Encrypt** bila DNS belum lewat Cloudflare), tempel sertifikat. Cara mudah bersama Cloudflare: lihat bagian 8.2 (Origin Certificate), tempel *Certificate (PEM)* dan *Private key*, klik **Save**, nyalakan **Force HTTPS**.
5. Buat file upstream. Server -> terminal:
   ```bash
   echo 'upstream earnapp_mgmt { server <TAILSCALE_IP>:3000; }' | sudo tee /www/server/panel/vhost/nginx/earnapp_upstream.conf
   ```
   Ini mendefinisikan nama `earnapp_mgmt` di level `http` (aaPanel memuat semua `*.conf` di folder itu). Alternatif lewat panel: **App Store -> Nginx -> Settings -> Config Modification**, tambahkan baris `upstream ...` di dalam blok `http { ... }`.
6. Kembali ke **Website** -> `<DOMAIN>` -> tab **Config**. Cari blok `server { ... }`. Tempel **seluruh isi** `deploy/nginx-aapanel.conf` di dalam blok itu (sebelum baris `}` penutup). Klik **Save**.
   **PENTING, lakukan sebelum Save:** pada konfigurasi bawaan aaPanel ada blok `location` berpola regex untuk berkas statis, misalnya `location ~ .*\.(gif|jpg|jpeg|png|bmp|swf)$ { ... }`, `location ~ .*\.(js|css)?$ { ... }`, dan `location ~ /\.` serta kemungkinan `location /` bawaan. **Hapus atau beri tanda `#` pada blok-blok itu.** Alasannya: Nginx memberi prioritas pada `location ~` (regex) di atas `location /` (awalan), sehingga berkas `/assets/*.js` dan `*.css` dari dashboard dilayani dari folder situs yang kosong dan menghasilkan 404, padahal seharusnya diteruskan ke server Node (hasilnya halaman putih).
7. **Jangan** memakai menu **Reverse proxy** bawaan aaPanel untuk situs yang sama: lokasi `/` bentrok dengan snippet dan header WebSocket tidak lengkap.
8. Pastikan konfigurasi valid: aaPanel menampilkan error bila salah. Lalu **App Store -> Nginx -> Reload**.

**Versi manual** (via SSH, untuk yang paham terminal):
```bash
cat /opt/earnapp-management/deploy/nginx-aapanel.conf
sudo nginx -t
sudo nginx -s reload
```
Baris pertama untuk menyalin isinya; `nginx -t` menguji sintaks; `nginx -s reload` menerapkan tanpa putus. (Di aaPanel biner nginx ada di `/www/server/nginx/sbin/nginx`.)

Hasil yang benar: `syntax is ok` dan `test is successful`. Lalu `https://<DOMAIN>` menampilkan halaman login (setelah langkah 8 selesai).

> **Jika gagal:**
> - **Halaman putih / 404 pada `.js` dan `.css`** (di konsol browser: `Failed to load resource ... 404`; buka F12 -> Network) = blok `location ~ ...(js|css)...` / gambar bawaan aaPanel masih aktif dan mengalahkan snippet. Kembali ke langkah 6, hapus/komentari semua blok `location ~` tersebut, Save, Reload Nginx.
> - `unknown directive` / `host not found in upstream "earnapp_mgmt"` = file upstream (langkah 5) belum ada atau diletakkan di dalam `server{}`.
> - `502 Bad Gateway` = server Node mati atau `<TAILSCALE_IP>` salah: `sudo systemctl status earnapp-mgmt`.
> - Dashboard terbuka tetapi "live" tidak tersambung = header WebSocket belum masuk; cek lagi bahwa snippet ditempel utuh.

### Bagian B: aaPanel + Apache

Apache butuh lima modul: `proxy`, `proxy_http`, `proxy_wstunnel` (jembatan WebSocket), `rewrite`, dan `headers`.

**Versi klik demi klik:**

1. **Website** -> **Add site** -> Domain `<DOMAIN>`, PHP version *Pure static*, **Submit** (situs akan memakai Apache bila itu web server aaPanel Anda).
2. Aktifkan modul: **App Store** -> Apache -> **Settings** -> tab **Module/Modules** -> nyalakan `proxy`, `proxy_http`, `proxy_wstunnel`, `rewrite`, `headers` (jika ada tombol Enable/Install). Bila menu itu tidak ada di versi Anda, pakai versi manual di bawah.
3. Pasang SSL seperti Bagian A langkah 4.
4. **Website** -> `<DOMAIN>` -> **Config** (konfigurasi Apache vhost). Cari blok `<VirtualHost *:443>`. Di dalamnya, **setelah** baris-baris SSL, tempel isi `deploy/apache-aapanel.conf`, lalu ganti `<TAILSCALE_IP>` pada baris `Define EARNAPP_UPSTREAM` dengan IP Tailscale VPS. Klik **Save**.
5. Muat ulang Apache: **App Store** -> Apache -> **Reload**.
6. Periksa aturan bawaan vhost: bila vhost aaPanel Anda memuat aturan statis atau `DocumentRoot`/`<Directory>`/`<FilesMatch>` yang melayani `.js`/`.css` dari folder situs, atau sudah memiliki `ProxyPass`/`RewriteRule` sendiri, nonaktifkan agar tidak bentrok dengan snippet (saya tidak dapat memastikan isi bawaan setiap versi aaPanel; ini pemeriksaan umum). Uji: `curl -sI https://<DOMAIN>/` harus dijawab server Node dan halaman tidak putih.

**Versi manual** (Debian/Ubuntu dengan paket `apache2`; di aaPanel ubah `LoadModule` di `/www/server/apache/conf/httpd.conf`):
```bash
sudo a2enmod proxy proxy_http proxy_wstunnel rewrite headers
sudo apachectl configtest
sudo systemctl reload apache2
```
`a2enmod` mengaktifkan modul, `configtest` menguji sintaks.

Hasil yang benar: `Syntax OK`.

> **Jika gagal:**
> - `Invalid command 'ProxyPass'` / `'RewriteEngine'` / `'RequestHeader'` = modul `proxy`/`rewrite`/`headers` belum aktif.
> - `No protocol handler was valid for the URL ... ws://` = `proxy_wstunnel` belum aktif.
> - `502`/`503` = server Node mati atau IP pada `Define EARNAPP_UPSTREAM` salah.
> - Halaman putih / 404 pada `.js` dan `.css` = ada aturan statis bawaan vhost (lihat langkah 6) yang mengalahkan `ProxyPass /`; nonaktifkan.
> - Dashboard terbuka tetapi live putus-putus = `ProxyTimeout` terlalu kecil; snippet memakai 86400.

### Bagian C: Nginx atau Apache tanpa aaPanel

**C1. Nginx murni.** Pasang Nginx lalu buat situs:
```bash
sudo apt install -y nginx
sudo nano /etc/nginx/sites-available/earnapp-mgmt
```
Isi berkas (ganti `<DOMAIN>`, `<TAILSCALE_IP>`, dan lokasi sertifikat; lalu **sisipkan isi `deploy/nginx-aapanel.conf`** pada tempat yang ditandai):
```nginx
upstream earnapp_mgmt { server <TAILSCALE_IP>:3000; }

server {
    listen 443 ssl http2;
    server_name <DOMAIN>;
    ssl_certificate     /etc/ssl/earnapp/origin.pem;
    ssl_certificate_key /etc/ssl/earnapp/origin.key;

    # >>> tempel isi deploy/nginx-aapanel.conf di sini <<<
    # atau: include /opt/earnapp-management/deploy/nginx-aapanel.conf;
}
```
```bash
sudo ln -s /etc/nginx/sites-available/earnapp-mgmt /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```
Hasil yang benar: `syntax is ok`.

**C2. Apache murni.**
```bash
sudo apt install -y apache2
sudo a2enmod ssl proxy proxy_http proxy_wstunnel rewrite headers
sudo cp /opt/earnapp-management/deploy/apache-aapanel.conf /etc/apache2/earnapp-proxy.conf
sudo nano /etc/apache2/earnapp-proxy.conf
sudo nano /etc/apache2/sites-available/earnapp-mgmt.conf
```
Baris pertama menyalin snippet; baris kedua mengubah **salinan** (ganti `<TAILSCALE_IP>` pada `Define EARNAPP_UPSTREAM`), bukan berkas di repositori (supaya `git pull` tidak bentrok). Berkas ketiga adalah situsnya. Isi:
```apache
<VirtualHost *:443>
    ServerName <DOMAIN>
    SSLEngine on
    SSLCertificateFile    /etc/ssl/earnapp/origin.pem
    SSLCertificateKeyFile /etc/ssl/earnapp/origin.key
    Include /etc/apache2/earnapp-proxy.conf
</VirtualHost>
```
```bash
sudo a2ensite earnapp-mgmt
sudo apachectl configtest && sudo systemctl reload apache2
```
Hasil yang benar: `Syntax OK`.

**Sertifikat HTTPS tanpa aaPanel.** Cara paling mudah di belakang Cloudflare: **Origin Certificate** (bagian 8.2), simpan `origin.pem` dan `origin.key` di `/etc/ssl/earnapp/` (`sudo chmod 600 /etc/ssl/earnapp/origin.key`). Alternatif: **certbot** (Let's Encrypt) dengan tantangan DNS Cloudflare: `sudo apt install -y certbot python3-certbot-dns-cloudflare`, lalu ikuti https://certbot-dns-cloudflare.readthedocs.io. Tantangan HTTP biasa gagal bila port 80 hanya terbuka untuk IP Cloudflare.

> **Jika gagal:** `Address already in use` = ada web server lain (mis. aaPanel) yang memakai 443; pakai Bagian A/B saja.

---

## 8. Cloudflare: DNS, SSL, WebSocket, Access, hanya IP Cloudflare

**8.1 DNS.** Di Cloudflare: domain -> **DNS** -> **Add record**: Type `A`, Name `mgmt` (atau subdomain Anda), IPv4 = `<IP_PUBLIK_VPS>`, **Proxy status = Proxied** (awan oranye). Hasil yang benar: `nslookup <DOMAIN>` menampilkan IP Cloudflare, bukan IP VPS.

**8.2 SSL.** Cloudflare -> **SSL/TLS** -> **Overview**: mode **Full (strict)**. Lalu **SSL/TLS -> Origin Server -> Create Certificate** (biarkan default, 15 tahun), salin *Origin Certificate* dan *Private Key* untuk dipasang di web server (Bagian A langkah 4, atau Bagian C). Kunci privat hanya ditampilkan sekali.

**8.3 WebSocket.** Cloudflare -> **Network** -> **WebSockets: On** (biasanya sudah aktif). Hasil yang benar: halaman "live" di dashboard menampilkan data mengalir.

**8.4 Cloudflare Access.** Access = gerbang login sebelum halaman Anda terbuka. Zero Trust -> **Access** -> **Applications** -> **Add an application** -> *Self-hosted*: Application domain `<DOMAIN>`; policy **Allow** dengan *Include -> Emails* = email Anda saja. Hasil yang benar: membuka `https://<DOMAIN>` di jendela privat meminta kode email dulu.

> Agen STB tidak melewati Cloudflare (Access akan menolak); mereka memakai Tailscale.

**8.5 Hanya IP Cloudflare ke 80/443.** Sudah dikerjakan di 3.6. Verifikasi: dari jaringan lain, `curl -m 5 http://<IP_PUBLIK_VPS>` harus *timeout*. Opsional: **Authenticated Origin Pulls** (SSL/TLS -> Origin Server), simpan CA `origin-pull-ca.pem` dari https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/ dan tambahkan di Nginx `ssl_client_certificate ...; ssl_verify_client on;`.

> **Jika gagal:** `Error 521/522` = web server mati atau ufw memblokir Cloudflare; `Error 525/526` = sertifikat origin salah; `Error 502` = server Node mati.

---

## 9. Docker: Chrome untuk sesi EarnApp (login Google sekali)

**Apa itu Docker?** Bayangkan **kontainer pengiriman**: aplikasi dan semua pernak-perniknya dikemas dalam satu kotak standar yang sama di komputer mana pun. **Container** = kotak yang sedang berjalan; **image** = cetakan kotaknya. Di sini hanya Chrome yang ada di Docker, supaya terisolasi dari server. **Docker Compose** = berkas resep (`docker-compose.yml`) untuk menyalakan beberapa kotak sekaligus.

Server membaca pendapatan EarnApp lewat Chrome ini (disebut **CDP**, Chrome DevTools Protocol, "setir jarak jauh" untuk Chrome). Anda login Google **sekali** lewat **noVNC** (layar Chrome yang dilihat di browser), lalu sesi tersimpan di volume.

**9.1 Pasang Docker Engine dan plugin Compose** (Debian/Ubuntu, repositori resmi Docker). Lewati bila `docker compose version` sudah jalan.
```bash
sudo apt update
sudo apt install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL "https://download.docker.com/linux/$(. /etc/os-release && echo "$ID")/gpg" -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$(. /etc/os-release && echo "$ID") $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo docker run --rm hello-world
docker compose version
```
Hasil yang benar: `Hello from Docker!` dan `Docker Compose version v2.x`.

> **Jika gagal:** `Unable to locate package docker-ce` = baris `deb ...` salah (cek `cat /etc/apt/sources.list.d/docker.list`); turunan Ubuntu (Mint, dll) memakai nama kode Ubuntu induknya.

**9.2 Isi `deploy/.env`.** Berkas ini dibaca `docker compose`.
```bash
cd /opt/earnapp-management/deploy
sudo cp .env.example .env && sudo chmod 600 .env
sudo nano .env
```
Isi:
```
TAILSCALE_IP=<TAILSCALE_IP>
NOVNC_USER=owner
NOVNC_PASSWORD=<NOVNC_PASSWORD>
CHROME_IMAGE_TAG=<VERSI_CHROME>
SOCAT_IMAGE_TAG=<VERSI_SOCAT>
```
- `NOVNC_PASSWORD` wajib; buat dengan `openssl rand -base64 24`. Compose menolak jalan bila kosong.
- Versi image sengaja **dipin** (tanpa `:latest`). Cari tag versi terbaru di https://github.com/linuxserver/docker-chromium/pkgs/container/chromium (untuk Chrome) dan https://hub.docker.com/r/alpine/socat/tags (untuk socat). Perbarui dengan sengaja, bukan lewat `pull` sembarangan.

**9.2b WAJIB: izinkan Docker memakai IP Tailscale sebelum Tailscale siap (`net.ipv4.ip_nonlocal_bind=1`).** Kenapa: noVNC dipasang di `<TAILSCALE_IP>:6080`. Saat VPS menyala ulang, Docker sering lebih cepat hidup daripada Tailscale, sehingga alamat `100.x` belum ada. Docker lalu gagal (`cannot assign requested address`) dan container `earnapp-chrome` **tidak dicoba lagi** (aturan `restart: unless-stopped` hanya menghidupkan ulang container yang mati saat berjalan, bukan yang gagal start). Akibatnya Chrome dan CDP (`127.0.0.1:9222`) mati sampai Anda menyalakannya sendiri. Pengaturan kernel ini mengizinkan program "memesan" alamat yang belum terpasang, jadi Docker bisa start dan alamatnya otomatis aktif begitu Tailscale siap.
```bash
cd /opt/earnapp-management
sudo install -m 644 deploy/99-earnapp-nonlocal-bind.conf /etc/sysctl.d/99-earnapp-nonlocal-bind.conf
sudo sysctl --system
sysctl net.ipv4.ip_nonlocal_bind
```
Hasil yang benar: baris terakhir `net.ipv4.ip_nonlocal_bind = 1`.

Pengaman tambahan (disarankan): minta Docker menunggu Tailscale saat boot.
```bash
sudo mkdir -p /etc/systemd/system/docker.service.d
printf '[Unit]\nAfter=tailscaled.service\nWants=tailscaled.service\n' | sudo tee /etc/systemd/system/docker.service.d/10-after-tailscale.conf
sudo systemctl daemon-reload
```
(Ini saja tidak cukup, karena Tailscale bisa "hidup" sebelum alamat `100.x` terpasang; karena itu sysctl di atas tetap wajib.)

> **Jika gagal:** setelah VPS reboot, `sudo docker compose ps` menunjukkan `earnapp-chrome` berstatus `Exited` (atau tidak ada) = langkah 9.2b belum dijalankan. Jalankan 9.2b, lalu `cd /opt/earnapp-management/deploy && sudo docker compose up -d`.

**9.3 Nyalakan.** Mengunduh image dan menjalankan dua container (Chrome dan jembatan CDP).
```bash
cd /opt/earnapp-management/deploy
sudo docker compose up -d
sudo docker compose ps
```
Hasil yang benar: `earnapp-chrome` dan `earnapp-cdp-proxy` berstatus `running`/`Up`.

> **Jika gagal:** `set-NOVNC_PASSWORD-in-deploy-dotenv` = ada nilai di `.env` yang kosong. `manifest unknown` = tag image salah. `port is already allocated` = port 6080/9222 sudah dipakai.

**9.4 Login Google SEKALI lewat noVNC.**
1. Pastikan PC Anda juga memakai Tailscale (aplikasi Tailscale aktif, akun yang sama).
2. Buka `http://<TAILSCALE_IP>:6080`. Login dengan `NOVNC_USER` / `<NOVNC_PASSWORD>`.
3. Di jendela Chrome yang muncul, buka `https://earnapp.com/dashboard` dan **login dengan Google** (akun yang terdaftar di EarnApp). Selesaikan verifikasi 2 langkah bila diminta.
4. Setelah dashboard EarnApp tampil, tutup tab noVNC. Sesi tersimpan di volume `chrome-profile` dan bertahan saat container di-restart.

**Jika Google menolak/menantang login** (sering terjadi dari IP datacenter, "Browser ini mungkin tidak aman"): pakai **exit node rumah** sekali saja.
1. Di perangkat di rumah (PC/STB dengan Tailscale): jadikan sebagai exit node. Linux: aktifkan IP forwarding (`echo 'net.ipv4.ip_forward = 1' | sudo tee /etc/sysctl.d/99-tailscale.conf && sudo sysctl -p /etc/sysctl.d/99-tailscale.conf`) lalu `sudo tailscale set --advertise-exit-node`. Windows/Mac: di aplikasi Tailscale pilih **Run exit node**. Lalu **setujui** di konsol admin https://login.tailscale.com/admin/machines (menu titik tiga pada perangkat -> Edit route settings -> centang *Use as exit node*).
2. Di VPS: `sudo tailscale set --exit-node=<NAMA_NODE_RUMAH> --exit-node-allow-lan-access=true`. Mulai saat ini trafik VPS keluar lewat IP rumah.
3. Ulangi 9.4 langkah 2-4.
4. **Lepas** exit node: `sudo tailscale set --exit-node=`.

> Hati-hati: selama exit node aktif, trafik VPS lewat rumah. Pastikan SSH Anda lewat Tailscale agar tidak terputus. Jika node rumah mati saat aktif, VPS kehilangan internet: lepas lewat konsol panel VPS.

**9.5 Periksa CDP.** CDP harus hanya di loopback VPS.
```bash
curl -s http://127.0.0.1:9222/json/version
ss -ltnp | grep 9222
```
Hasil yang benar: JSON dengan `"Browser": "Chrome/..."`; `ss` menampilkan `127.0.0.1:9222` (bukan `0.0.0.0:9222`).

> **Jika gagal:** kosong = container belum siap (tunggu 30 detik, `sudo docker compose logs chrome`). Batasi lebih lanjut dengan aturan owner-match di `deploy/README.md` bagian "Membatasi akses CDP" (sangat disarankan bila VPS dipakai website lain).

**9.6 Pilih penyedia sesi di Pengaturan.** Setelah login web (bagian 10): menu **Pengaturan** -> **Penyedia sesi EarnApp** -> pilih **Chrome CDP**, isi **URL CDP** `http://127.0.0.1:9222`, simpan. Hasil yang benar: lencana "Sesi" menjadi valid setelah polling berikutnya (maks. sekitar 5 menit). (Alternatif **Cookie manual** hanya cadangan.)

**9.7 Operasi harian.**
```bash
cd /opt/earnapp-management/deploy
sudo docker compose logs -f --tail 100 chrome
sudo docker compose stop
sudo docker compose up -d
sudo docker compose down
```
Berturut-turut: lihat log; matikan sementara; nyalakan lagi; hapus container (login Google **tetap tersimpan** di volume; jangan tambahkan `-v`, itu menghapus login).

**Memperbarui Chrome:** ubah `CHROME_IMAGE_TAG` di `deploy/.env` ke tag baru, lalu `sudo docker compose pull && sudo docker compose up -d`.

**Penggunaan RAM:** Chrome dibatasi `mem_limit: 1g` (plus 32 MB socat). Di VPS 4 GB: server Node maks. 600 MB, Chrome sampai 1 GB, sisanya untuk sistem dan aaPanel. Pantau dengan `free -h` dan `sudo docker stats --no-stream`.

---

## 10. Login pertama ke web (TOTP) dan enroll token

1. Buka `https://<DOMAIN>` (lewati gerbang Cloudflare Access bila ada).
2. Masukkan **password** (`<PASSWORD_ADMIN>`) dan **kode TOTP** 6 digit dari aplikasi authenticator, klik **Masuk**.

Hasil yang benar: dashboard terbuka (kosong sampai ada STB).

> **Jika gagal:** "Password atau kode TOTP salah" = jam HP tidak sinkron (nyalakan waktu otomatis) atau `TOTP_SECRET` di aplikasi berbeda dengan di `/etc/earnapp-mgmt.env`. Terkunci karena gagal berulang = tunggu beberapa menit.

3. Buka **Pengaturan** (bagian **Ambang & pendaftaran**) -> **Token pendaftaran agen**: isi `<ENROLL_TOKEN>` (acak, min. 16 karakter; buat dengan `openssl rand -base64 24`), simpan. Token ini hanya bisa ditulis, tidak bisa dibaca lagi, jadi **simpan di catatan Anda**.
4. Atur penyedia sesi (9.6) dan, bila perlu, Telegram.

Pada bagian yang sama ada **Siklus idle** (`idle_cycles`, bawaan 3): STB berstatus **idle** bila `earned_total` tidak naik selama N jam berturut-turut (N checkpoint per jam berturut-turut tanpa kenaikan). Jam yang datanya hilang tidak dihitung "tidak naik", dan sebelum ada N+1 checkpoint berturut-turut STB tidak dianggap idle.

Cara kerja enroll token: dipakai **hanya untuk pendaftaran pertama** tiap STB. Server membalas token khusus STB itu, yang disimpan agen di `/etc/earnapp-agent/state` (izin 600) dan dipakai seterusnya.

---

## 11. Instalasi skrip dan agen di setiap STB

### Bagian 1. Prasyarat

Setiap STB harus punya:
- **Armbian** (Debian/Trixie) arm64 dengan systemd, dapat diakses SSH.
- **Tailscale**: paketnya boleh dipasang lebih dulu, tetapi **bergabung ke tailnet (`tailscale up`) dilakukan SETELAH `stb-net-setup identity` dan reboot** (lihat Bagian 2), karena `identity` menghapus state Tailscale. Catat nama host/IP Tailscale-nya setelah itu.
- **EarnApp** terpasang dan jalan (`earnapp status`), supaya `earnapp showid` mengeluarkan uuid perangkat.
- Akses internet. Go **tidak** perlu di STB; biner agen dibangun di PC Anda atau VPS.

### Bagian 2. Skrip yang sudah ada (jangan diulang buta)

Dua skrip ini sudah terpasang di setiap STB dan **tidak diubah** oleh sistem ini. Agen hanya menjalankannya (preset).

| Skrip | Fungsi | Catatan |
|---|---|---|
| `install-wifiid-stb.sh` | memasang dependensi, memasang `/usr/local/bin/wifiid-stb` (login WiFi.id otomatis, Wi-Fi backup, voucher, service `wifiid-stb@<profil>`) | dijalankan **sekali** per STB sebagai root; konfigurasi akun/profil dilakukan di `wifiid-stb` |
| `stb-net-setup.sh` | `migrate` (NetworkManager jadi satu-satunya pengelola jaringan, driver, regdom, zona waktu), `identity` (reset identitas per unit), `qc`/`check`, `rollback`; memasang `/usr/local/sbin/stb-net-setup` | `migrate` dulu (aman lewat tethering USB); `identity <nama>` per unit **setelah** STB terpasang ke eMMC dan boot dari eMMC (menolak berjalan di microSD kecuali `--force`), lalu **reboot**; `identity` menghapus `/var/lib/tailscale/tailscaled.state`, membuat ulang kunci host SSH dan mengganti hostname; setelah itu `qc`/`check` |

Aturan:
- Jika STB sudah menjalankan `wifiid-stb --status` dan `stb-net-setup check` tanpa error, **lewati bagian ini**.
- Jangan menjalankan ulang `stb-net-setup migrate`/`identity`/`rollback` tanpa alasan: ketiganya **mengubah jaringan** (bisa memutus SSH) dan tidak dijadikan preset.
- **Urutan yang benar untuk STB baru** (jangan dibalik):
  1. Pasang Armbian ke eMMC dan boot dari eMMC (`install-aml.sh`).
  2. `sudo bash stb-net-setup.sh migrate`.
  3. `sudo stb-net-setup identity <nama>` lalu `sudo reboot` (mereset machine-id, kunci SSH, hostname, dan state Tailscale).
  4. `sudo tailscale up --hostname <nama>` (bergabung ke tailnet dengan identitas baru).
  5. `sudo bash install-wifiid-stb.sh`.
  6. EarnApp.
  7. Agen (Bagian 3).
- **Jika gagal setelah `identity` atau pasang ulang STB:** `install-fleet.sh`/`ssh` menolak dengan `Host key verification failed` / `REMOTE HOST IDENTIFICATION HAS CHANGED` karena kunci host SSH STB berubah. Di mesin yang menjalankan SSH hapus kunci lama: `ssh-keygen -R <IP-atau-nama-STB>` (lakukan juga untuk nama Tailscale-nya, mis. `ssh-keygen -R stb-07` dan `ssh-keygen -R 100.x.y.z`). Catatan: `install-fleet.sh` memakai `StrictHostKeyChecking=accept-new`, artinya **host baru diterima otomatis pada koneksi pertama**, tetapi host yang kuncinya BERUBAH tetap ditolak (perlindungan dari penyamaran).

Cek cepat di STB:
```bash
ls -l /usr/local/bin/wifiid-stb /usr/local/sbin/stb-net-setup
sudo wifiid-stb --status
```
Hasil yang benar: kedua berkas ada dan status WiFi.id tercetak. Jika `install.sh` agen tidak menemukan `/usr/local/bin/wifiid-stb`, ia hanya **memperingatkan** (tidak gagal), tetapi preset `wifiid_*` dan `bk_*` akan gagal sampai skrip itu dipasang.

### Bagian 3. Memasang agen

**11.3.1 Bangun biner rilis** (di PC Anda atau VPS yang punya Go dan bash; STB tidak butuh Go). Skrip build resmi mengompilasi agen untuk prosesor STB, mengisi nomor versi, dan mencetak checksum.
```bash
cd /opt/earnapp-management
sudo env "PATH=$PATH" bash agent/build.sh   # di PC/folder milik Anda sendiri cukup: bash agent/build.sh
ls -l dist/
```
Hasil yang benar: ada `dist/earnapp-agent-linux-arm64` (bawaan) dan `dist/earnapp-agent-linux-armv7` (cadangan), masing-masing beberapa MB, dan di akhir dua baris `sha256`. **Bandingkan** kedua angka sha256 itu dengan `docs/RELEASE-CHECKSUMS.txt` (harus sama persis; bila beda, Anda tidak membangun versi rilis yang sama, mis. versi Go lain atau kode berubah). Biner mana yang dipakai: jalankan `uname -m` di STB; `aarch64` = biner **arm64** (normal untuk HG680-P/S905X Armbian), `armv7l` = biner **armv7** (tambahkan `--binary ./earnapp-agent-linux-armv7` ke `install.sh`, atau `--binary dist/earnapp-agent-linux-armv7` ke `install-fleet.sh`). (`install-fleet.sh` default mencari `dist/earnapp-agent-linux-arm64` di akar repositori.) Jangan memakai `go build` mentah: hasilnya bernomor versi `dev`, tanpa armv7, dan checksum-nya tidak cocok dengan rilis.

> **Jika gagal:** `go: command not found` = pasang Go (https://go.dev/dl/) di mesin build.

**11.3.1a Jika Go bentrok dengan aaPanel (checksum beda atau galat `does not match go tool version`).** aaPanel ("Go Project") memasang Go sendiri di `/usr/local/btgo` dan mengekspor `GOROOT=/usr/local/btgo`, sehingga di VPS bisa ada lebih dari satu Go (mis. Go aaPanel 1.25.0 dan Go snap/manual 1.27.4). `build.sh` memakai `go` pertama di `PATH` dan memaksa `GOTOOLCHAIN=local`, jadi Go yang salah menghasilkan checksum yang berbeda dari `docs/RELEASE-CHECKSUMS.txt` (rilis dibangun dengan **go1.27.4**; versi Go lain, walau kodenya sama, memberi checksum lain). Jangan menonaktifkan atau menghapus Go aaPanel; cukup pastikan build memakai Go yang benar.

1. **Lihat Go mana yang terpakai:**
   ```bash
   which -a go                      # urutan di PATH; yang pertama dipakai build.sh
   bash -c 'which go; go version'   # sama seperti yang dilihat build.sh (shell non-interaktif)
   env | grep -i '^GO'              # GOROOT dari aaPanel?
   ```
   Baris pertama output `build.sh` juga mencetak versi Go yang dipakai (`# go version go1.27.4 linux/amd64 ...`); itu harus `go1.27.4`.
2. **Pakai Go 1.27.4 hanya untuk perintah build** (tanpa mengubah aaPanel). Dua hal wajib: letakkan Go 1.27.4 di depan `PATH`, dan **buang `GOROOT`** (kalau tidak, kompiler 1.27.4 membaca library standar Go aaPanel dan gagal dengan `compile: version "go1.25.0" does not match go tool version "go1.27.4"`):
   ```bash
   cd /opt/earnapp-management
   # contoh: Go 1.27.4 dari snap
   env -u GOROOT PATH="/snap/bin:$PATH" bash agent/build.sh
   ```
3. **Jika belum ada Go 1.27.4**, pasang tarball resmi ke folder terpisah (tidak menyentuh snap maupun aaPanel), lalu pakai dengan cara yang sama:
   ```bash
   cd /tmp && curl -LO https://go.dev/dl/go1.27.4.linux-amd64.tar.gz
   sudo mkdir -p /opt/go1.27.4 && sudo tar -C /opt/go1.27.4 -xzf go1.27.4.linux-amd64.tar.gz
   cd /opt/earnapp-management
   env -u GOROOT PATH="/opt/go1.27.4/go/bin:$PATH" bash agent/build.sh
   ```
4. **Periksa hasilnya:** baris pertama `# go version go1.27.4 linux/amd64 ...` dan dua baris `sha256` sama dengan `docs/RELEASE-CHECKSUMS.txt` (0.3.0: arm64 `c4b394f5…`, armv7 `dfb4bb25…`). Cocok = biner sah dipasang ke STB.

Bila Go sudah benar tetapi checksum masih beda, periksa sumbernya: `git rev-parse HEAD` harus commit rilis, `git status --short` tidak boleh menampilkan berkas di `agent/`, dan `git ls-files --eol agent | grep -v 'i/lf'` harus kosong. **Ujung baris berkas Go mengubah checksum** (Go meng-hash isi sumber): di Windows dengan `core.autocrlf=true` berkas CRLF memberi checksum lain. Repositori sekarang memaksa LF untuk `*.go`, `go.mod`, dan `go.sum` lewat `.gitattributes`; setelah `git pull` di Windows, lakukan `git add --renormalize .` dan periksa `git status` bila checkout lama masih CRLF. Biner dari build yang bukan versi rilis tetap berfungsi, tetapi jangan membandingkannya dengan checksum rilis; catat checksum build Anda sendiri bila memakainya.

**11.3.2 Satu STB: `install.sh`.** Salin tiga berkas (`install.sh`, `earnapp-agent.service`, biner) ke satu folder di STB, lalu di STB:
```bash
echo "<ENROLL_TOKEN>" > token.txt && chmod 600 token.txt
sudo bash install.sh --dry-run --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --station stb-01 --binary ./earnapp-agent-linux-arm64
sudo bash install.sh --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --station stb-01 --binary ./earnapp-agent-linux-arm64
shred -u token.txt
```
Berturut-turut: simpan token di berkas pribadi (lebih aman daripada `--token` yang terlihat di `ps`); uji tanpa mengubah apa pun (`--dry-run`); pasang sungguhan; hapus berkas token. `--station` hanya `A-Za-z0-9._-` (1-64 karakter). Opsi `--skip-if-installed` keluar tanpa perubahan bila agen sudah terpasang dan aktif.

Hasil yang benar:
```bash
systemctl status earnapp-agent --no-pager
```
`active (running)`. STB muncul di dashboard dalam sekitar 1 menit. Di akhir, `install.sh` **otomatis me-restart agen** (`systemctl restart earnapp-agent`, jadi biner/pengaturan baru langsung dipakai tanpa reboot) dan mencetak `earnapp-agent version now running: <versi>`; versi itu harus sama dengan versi rilis (mis. `0.3.0`).

> **Jika gagal:** `must run as root` = awali dengan `sudo`. `token file ... is group/world readable` = `chmod 600 token.txt`. `agent binary not found` = tambahkan `--binary`. Lihat log: `journalctl -u earnapp-agent -n 50 --no-pager`.

**11.3.3 BANYAK STB: `install-fleet.sh`.** Dijalankan dari **satu mesin** (PC atau VPS) yang bisa SSH ke semua STB lewat Tailscale. Alat ini menyalin biner dan `install.sh` ke tiap STB, menjalankannya, lalu melaporkan OK/GAGAL per STB.

1. Buat daftar STB, satu per baris `nama-host[,station]` (`#` komentar, baris kosong diabaikan):
   ```bash
   cat > hosts.txt <<'EOF'
   # nama Tailscale atau IP, lalu nama stasiun (opsional)
   stb-01
   stb-02,Rumah-Budi
   100.101.102.110,stb-03
   EOF
   ```
   (Hapus spasi indentasi di depan baris bila menyalin dari panduan.)
2. Simpan enroll token di berkas pribadi:
   ```bash
   ( umask 077; printf '%s\n' '<ENROLL_TOKEN>' > token.txt )
   ```
3. **Coba dulu (`--dry-run`)**: hanya mencetak rencana; token ditampilkan sebagai `***`, tidak ada SSH yang dijalankan.
   ```bash
   bash agent/install-fleet.sh --hosts hosts.txt --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --dry-run
   ```
4. Jalankan sungguhan (3 STB paralel secara default; `--jobs` maks. 10):
   ```bash
   bash agent/install-fleet.sh --hosts hosts.txt --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --user root --jobs 3
   ```
   Pakai `--tailscale` bila STB mengizinkan **Tailscale SSH** (`tailscale up --ssh` di STB) dan Anda tidak memakai kunci SSH biasa.

   **Kalau STB Anda login root memakai PASSWORD (bukan kunci SSH)** dan semua STB memakai password yang sama, pakai salah satu:
   ```bash
   # a) ketik password sekali (tidak tampil di layar, tidak disimpan):
   bash agent/install-fleet.sh --hosts hosts.txt --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --ask-password

   # b) atau simpan di berkas sementara (hanya Anda yang boleh baca):
   printf '%s
' '<PASSWORD_ROOT_STB>' > rootpw.txt && chmod 600 rootpw.txt
   bash agent/install-fleet.sh --hosts hosts.txt --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --password-file rootpw.txt
   shred -u rootpw.txt        # hapus setelah selesai
   ```
   Cara kerjanya: skrip tidak pernah menaruh password di baris perintah (tidak terlihat di `ps`) dan tidak mencetaknya (tampil `***`). SSH meminta password lewat berkas bantu sementara (`SSH_ASKPASS`) yang dihapus setelah selesai. Syaratnya: (1) hanya untuk `--user root`; (2) tidak bisa digabung dengan `--tailscale` (Tailscale SSH tidak memakai password); (3) mesin yang menjalankan skrip butuh OpenSSH 8.4 atau lebih baru (VPS Debian 11+/Ubuntu 22.04+ sudah cukup; jalankan dari VPS, bukan dari Windows); (4) di tiap STB, SSH harus mengizinkan login root dengan password: di `/etc/ssh/sshd_config` harus ada `PermitRootLogin yes` dan `PasswordAuthentication yes`, lalu `sudo systemctl restart ssh`. Cek satu STB dulu: `ssh root@<host>` harus meminta password dan berhasil masuk.
5. Hapus token: `shred -u token.txt`.

Hasil yang benar: tabel ringkasan seperti
```
STATUS HOST                             STATION              KETERANGAN
OK     stb-01                           stb-01               terpasang
OK     stb-02                           Rumah-Budi           dilewati (agen sudah terpasang)
GAGAL  100.101.102.110                  stb-03               tidak bisa tersambung (SSH/Tailscale)
Ringkasan: 2 OK, 1 GAGAL dari 3 STB.
```
Skrip keluar dengan kode non-nol bila ada yang GAGAL; jalankan ulang hanya untuk host yang gagal (buat `hosts.txt` baru berisi host itu). STB yang agennya sudah aktif dilewati. **Pembaruan rutin** (biner baru): bangun ulang biner (11.3.1) lalu jalankan dengan `--reinstall`; token per-STB di `/etc/earnapp-agent/state` **dipertahankan**, jadi TIDAK perlu enroll ulang. Agen di tiap STB **di-restart otomatis** oleh `install.sh` sehingga versi baru langsung jalan (tanpa reboot), dan log tiap host mencetak `earnapp-agent version now running: <versi>`. Hanya bila Anda sengaja ingin STB mendaftar ulang, pakai `--reset-state` (menghapus state; tekan dulu **Izinkan enroll ulang** per stasiun di halaman Detail STB).

Keamanan token: tidak pernah dicetak, tidak ada di baris perintah SSH/`ps`; dikirim lewat stdin SSH ke berkas sementara izin 600 di STB yang dihapus setelah selesai.

> **Jika gagal:**
> Bila ada host GAGAL, ringkasan mencetak **8 baris terakhir log host itu** (token disamarkan) dan di akhir menulis `Log per host disimpan di: <folder>`; baca file `log.N` di sana (N = urutan baris di `hosts.txt`, mulai 0). Hapus foldernya bila sudah selesai. Pesan SSH asli ikut tercetak, jadi cocokkan dengan daftar ini:
> - `Permission denied (publickey...)` = kunci SSH Anda belum terpasang di STB (`ssh-copy-id root@<host>`) atau gunakan `--tailscale`; user non-root butuh `sudo` tanpa password dan `--user NAMA`.
> - `Permission denied (publickey,password)` atau pesan "periksa password root" saat memakai `--password-file`/`--ask-password` = password salah, atau STB melarang login root dengan password (`PermitRootLogin`/`PasswordAuthentication` di `/etc/ssh/sshd_config`). Coba manual dulu: `ssh root@<host>`.
> - `REMOTE HOST IDENTIFICATION HAS CHANGED` / `Host key verification failed` = kunci host STB berubah (setelah `identity`/pasang ulang): `ssh-keygen -R <host>`.
> - Dengan `--tailscale`, tampak diam lalu waktu habis = ACL Tailscale SSH memakai action `check` (menunggu autentikasi ulang di browser). Ubah aturan SSH untuk tag STB menjadi action `accept`.
> - Pemeriksaan izin token memerlukan `stat` GNU atau BSD (Linux/VPS/macOS); di Windows jalankan dari VPS/WSL.
> - `tidak bisa tersambung (SSH/Tailscale)` = pesan umum; baris SSH asli di atasnya menjelaskan sebabnya. Biasanya STB mati/offline di Tailscale (`tailscale status`) atau nama host salah.
> - `jawaban STB tidak dikenal` = STB tidak punya `mktemp`/`/tmp` yang bisa ditulis.
> - `token file ... readable` = `chmod 600 token.txt`.
> - Waktu habis = naikkan `--timeout 300`.

**11.3.4 Periksa di dashboard.** Dalam 1-2 menit tiap STB muncul dengan CPU, suhu, uptime, IP lokal/publik. Status `earning` muncul setelah polling EarnApp berikutnya (maks. sekitar 5 menit).

**11.3.5 Nama STB dan pencocokan uuid EarnApp.** Stasiun dibuat otomatis dari `--station`. Agen membaca uuid perangkat dari EarnApp dan mengirimkannya; server mencocokkan dengan perangkat di akun EarnApp. Untuk memeriksa manual di STB:
```bash
sudo earnapp showid
```
Hasil yang benar: uuid bentuk `sdk-node-...`. Bandingkan dengan perangkat di dashboard EarnApp. Jika di dashboard kita jumlah "tak terpetakan" > 0, uuid STB itu belum terbaca (EarnApp belum terpasang/ter-register di STB) atau berbeda akun.

Pasang ulang STB yang token per-STB-nya hilang (mis. ganti kartu SD) atau yang sengaja didaftarkan ulang: tekan **Izinkan enroll ulang** di halaman Detail STB, lalu jalankan installer dengan `--reset-state` (`install.sh --reset-state ...` atau `install-fleet.sh --reset-state ...`). Tanpa `--reset-state`, reinstall mempertahankan token lama.

### Bagian 4. Preset yang terpasang (tabel preset dan perintah)

Preset = tombol perintah siap pakai di dashboard (Perintah/Detail STB). Server hanya mengirim **nama** preset; perintah sebenarnya tetap (konstanta) di agen, jadi tidak ada teks bebas dari server. Semua dijalankan sebagai root dengan batas waktu 60 detik (kecuali disebut). Tingkat bahaya: `none` aman; `caution` hati-hati; `high` selalu meminta konfirmasi ketik.

<!-- presets:start -->
| Preset | Label | Kategori | Bahaya | Perintah di STB |
|---|---|---|---|---|
| `restart_earnapp` | Restart EarnApp | EarnApp | caution | restart layanan EarnApp |
| `earnapp_status` | Status EarnApp | EarnApp | none | `earnapp status` |
| `earnapp_log` | Lihat log EarnApp | EarnApp | none | `journalctl -u earnapp -n 200 --no-pager` |
| `wifiid_status` | Status WiFi.id | WiFi.id | none | `wifiid-stb --status` |
| `wifiid_login` | Login WiFi.id | WiFi.id | none | `wifiid-stb --login` (batas 200 dtk) |
| `wifiid_resume` | Lanjutkan auto-login | WiFi.id | none | `wifiid-stb --resume` |
| `wifiid_renew_ip` | Ganti IP publik | WiFi.id | caution | `wifiid-stb --renew-ip 3` (1-4 menit; batas 300 dtk) |
| `wifiid_service_restart` | Restart layanan WiFi.id | WiFi.id | caution | `systemctl restart "wifiid-stb@<profil-aktif>.service"` |
| `wifiid_vouchers` | Daftar voucher | WiFi.id | none | `wifiid-stb --voucher-list` |
| `wifiid_check_vouchers` | Cek voucher | WiFi.id | caution | `wifiid-stb --check-vouchers` (cek harian voucher; tidak mencetak apa pun bila sudah dicek hari ini; mode rotasi otomatis bisa mengaktifkan voucher berikutnya dan mengirim Telegram) |
| `bk_diag` | Diagnosa Wi-Fi backup | Wi-Fi backup | none | `wifiid-stb --bk-diag` |
| `bk_primary` | Kembali ke jalur utama | Wi-Fi backup | caution | `wifiid-stb --bk-primary` |
| `bk_switch` | Pindah ke Wi-Fi backup (10 menit) | Wi-Fi backup | high | `wifiid-stb --bk-switch 10` (pindah ke backup 10 menit; batas 150 dtk) |
| `net_check` | Cek jaringan | Jaringan | none | `stb-net-setup check` |
| `wifi_qc` | Uji kualitas Wi-Fi | Jaringan | none | `wifi-qc` (batas 120 dtk, hanya-baca, sekitar 1 menit) |
| `tailscale_status` | Status Tailscale | Jaringan | none | `tailscale status --self=true --peers=false` |
| `status` | Cek status | Sistem | none | uptime, beban, suhu, `df -h /`, `free -m` |
| `reboot` | Reboot perangkat | Sistem | high | `systemctl reboot` (setelah hasil terkirim) |
| `restart_tailscale` | Restart Tailscale | Sistem | caution | restart layanan Tailscale |
| `update_agent` | Perbarui agent | Sistem | caution | menjalankan `/etc/earnapp-agent/update.sh` bila ada (batas 120 dtk); tanpa berkas itu hanya mencetak petunjuk (untuk mahir) |
<!-- presets:end -->

Dua preset yang perlu dipahami risikonya:
- **`bk_switch`** memindahkan STB ke **Wi-Fi backup selama 10 menit**. Sambungan bisa putus sesaat (agen tersambung kembali lewat Tailscale). Jangan dipakai ke banyak STB sekaligus tanpa alasan; selama di backup, pendapatan dan IP bisa berubah. Kembali lebih cepat dengan `bk_primary`.
- **`wifiid_renew_ip`** logout, memutus, mengacak MAC, lalu login ulang sampai **IP publik berubah**; membekukan daemon WiFi.id sekitar 4 menit. Berguna untuk "IP kembar" (dua STB berbagi IP publik yang sama). Hanya untuk profil WMS-click dan **gagal bila STB sedang di Wi-Fi backup**. Jalankan satu STB per kali, bukan serentak.

Tidak tersedia sebagai preset (sengaja): `stb-net-setup migrate|identity|rollback`, menu interaktif `wifiid-stb`, dan `--configure`.

### Bagian 5. Wi-Fi backup di dashboard (membaca lencana)

Agen melaporkan jalur jaringan STB; server menurunkan **mode**. STB yang online tetapi memakai jalur cadangan ditandai sebagai **peringatan informatif**, bukan gangguan (tidak ada perbaikan otomatis):

| Lencana | Arti | Yang perlu dilakukan |
|---|---|---|
| (tanpa lencana) | jalur utama (Wi-Fi utama) | tidak ada |
| biru **Backup Wi-Fi** | STB memakai Wi-Fi cadangan | cek `bk_diag`; bila tidak sengaja, `bk_primary` |
| kuning **Failover** | trafik dialihkan ke interface lain (mis. USB/LAN) | cek jalur utama |
| abu **Tethering USB** | memakai HP tethering (jalur perawatan) | normal bila teknisi sedang bekerja; cabut bila selesai |
| **Kabel** | LAN | tidak ada |

Kisi STB memberi garis biru pada tile backup, ada KPI "Pakai backup", filter **Wi-Fi backup N**, dan strip peringatan di atas. Detail STB menampilkan SSID aktif, SSID utama/backup, alasan, dan riwayat pindah jalur. Notifikasi Telegram "pindah ke Wi-Fi backup" bisa dimatikan di Pengaturan. Bila data terakhir lebih dari 5 menit, mode dianggap tidak diketahui.

---

## 12. Uji akhir, pemecahan masalah, pembaruan, backup, glosarium

### 12.1 Checklist uji akhir
- [ ] `sudo systemctl status earnapp-mgmt` aktif; `sudo docker compose ps` dua container jalan.
- [ ] `https://<DOMAIN>` minta Cloudflare Access, lalu login password + TOTP berhasil.
- [ ] Halaman live tersambung (WebSocket jalan).
- [ ] `ss -ltnp | grep -E '3000|6080|9222'` menunjukkan alamat `<TAILSCALE_IP>` atau `127.0.0.1`, **tidak ada** `0.0.0.0`.
- [ ] `curl -m 5 http://<IP_PUBLIK_VPS>` dari luar *timeout* (hanya Cloudflare yang bisa ke 80/443).
- [ ] Penyedia sesi: lencana sesi valid.
- [ ] Satu STB uji muncul, `earnapp showid` cocok, preset `status` dan `wifiid_status` berjalan.
- [ ] IP klien di log/halaman benar (bukan IP Cloudflare/127.0.0.1) = `TRUST_PROXY_HOPS` tepat.
- [ ] Backup SQLite sudah dicoba dan restore pernah diuji (12.4).
- [ ] **Setelah reboot VPS** (`sudo reboot`, tunggu 2 menit): `sudo docker compose ps` (di `deploy/`) menunjukkan `earnapp-chrome` dan `earnapp-cdp-proxy` `Up`, dan `curl -s http://127.0.0.1:9222/json/version` menjawab. Bila `Exited`: pastikan `sysctl net.ipv4.ip_nonlocal_bind` = `1` (9.2b), lalu `sudo docker compose up -d`.
- [ ] `/etc/earnapp-mgmt.env`, `deploy/.env`, dan `/etc/earnapp-agent.env` izin 600; tidak ada rahasia di repositori.

Pemeriksaan otomatis berkas deploy: `bash deploy/check.sh`.

### 12.2 Pemecahan masalah (gejala, penyebab, solusi)

| Gejala | Penyebab | Solusi |
|---|---|---|
| 502 Bad Gateway | server Node mati / `<TAILSCALE_IP>` salah di proxy | `systemctl status earnapp-mgmt`, `journalctl -u earnapp-mgmt` |
| Halaman terbuka tapi live putus-putus | header WebSocket/timeout belum benar | tempel ulang snippet utuh; aktifkan `proxy_wstunnel` (Apache); Cloudflare WebSockets On |
| Error 521/522 | firewall memblokir Cloudflare atau web server mati | cek `ufw status`, ulangi loop IP Cloudflare |
| Error 525/526 | sertifikat origin salah | pasang ulang Origin Certificate; mode SSL Full (strict) |
| Server tidak mau start, `EADDRNOTAVAIL` | `HOST` bukan IP Tailscale VPS / Tailscale belum jalan | `tailscale ip -4`, perbaiki `HOST` |
| Login selalu "salah" | jam HP tidak sinkron / TOTP salah | sinkronkan waktu; cek `TOTP_SECRET` |
| Setelah reboot VPS `earnapp-chrome` `Exited`, lencana sesi tidak valid | Docker start sebelum Tailscale memberi IP 100.x (`cannot assign requested address`) | pasang `net.ipv4.ip_nonlocal_bind=1` (9.2b), lalu `sudo docker compose up -d` di `deploy/` |
| `docker compose` menolak jalan | `.env` belum lengkap | isi `TAILSCALE_IP`, `NOVNC_PASSWORD`, dua tag image |
| noVNC tidak terbuka | PC tidak di Tailscale / ufw tidak mengizinkan 6080 di `tailscale0` | aktifkan Tailscale, cek aturan 3.6 |
| Google menolak login | IP datacenter dianggap mencurigakan | exit node rumah (9.4) |
| Lencana sesi "kedaluwarsa" | login Google di Chrome habis | ulangi 9.4 (sekali lagi) |
| STB tidak muncul di dashboard | Tailscale STB mati / token enroll salah / `--server` salah | `tailscale status` di STB; `journalctl -u earnapp-agent`; pastikan token sama dengan Pengaturan |
| STB sudah terdaftar tapi agen ditolak (4401) | token per-STB hilang (kartu SD diganti) | **Izinkan enroll ulang** di Detail STB lalu pasang ulang dengan `--reset-state` |
| `Host key verification failed` saat `install-fleet.sh` | kunci SSH STB berubah (`identity`, pasang ulang) | `ssh-keygen -R <host>` lalu ulangi |
| Halaman putih, `.js`/`.css` 404 (aaPanel) | aturan `location ~` bawaan aaPanel mengalahkan snippet | hapus/komentari blok itu (Bagian A langkah 6) |
| `install-fleet.sh` GAGAL di satu host | SSH/Tailscale offline atau kunci belum dipasang | lihat kolom KETERANGAN, perbaiki, jalankan ulang hanya host itu |
| `wifiid_*` / `bk_*` gagal ("not found") | `wifiid-stb` belum dipasang di STB | jalankan `install-wifiid-stb.sh` (Bagian 2) |
| `wifiid_renew_ip` gagal | STB sedang di Wi-Fi backup atau profil bukan WMS-click | `bk_primary` dulu, lalu coba lagi |
| Setelah `bk_switch` STB hilang sesaat | normal (pindah jaringan) | tunggu sampai 10 menit; agen tersambung lagi lewat Tailscale |

### 12.3 Pembaruan
**Update 2 (agen 0.3.0)**: ikuti urutan ini di VPS. Server dan web dirilis bersama, jadi bangun dan restart keduanya.

1. **Backup basis data dulu** (migrasi 008/009 mengubah skema dan tidak bisa dibatalkan; cara backup: 12.4):
   ```bash
   sudo -u earnapp-mgmt sqlite3 /var/lib/earnapp-mgmt/earnapp.db ".backup '/var/lib/earnapp-mgmt/backup-pra-update2-$(date +%F).db'"
   ```
2. Cek `node -v` >= 22.12 (4.1), lalu:
   ```bash
   cd /opt/earnapp-management && sudo git pull
   (cd server && sudo npm ci && sudo npm run build)
   (cd web && sudo npm ci && sudo npm run build)
   sudo systemctl restart earnapp-mgmt
   ```
   Basis data **dimigrasi otomatis** saat server start (migrasi 008: tabel checkpoint earning dan withdraw; 009: riwayat uuid dan kolom perawatan). Tidak ada perintah migrasi manual. Cek `sudo journalctl -u earnapp-mgmt -n 30` tanpa error.
3. **Jam pertama setelah deploy:** angka "pendapatan hari ini" dan `earned24h` per STB menampilkan **0** sampai ada minimal **2 checkpoint per jam** (checkpoint ditulis sekali per jam pada jendela menit 20-30, jadi tunggu 1-2 jam). Status **idle** butuh N+1 checkpoint berurutan (N = Siklus idle, bawaan 3, jadi minimal 4 jam data): sebelum itu tidak ada STB yang idle karena earning. Ini normal, bukan kerusakan.
4. **Pengaturan baru** (halaman Pengaturan, bagian "Ambang & pendaftaran"; nilai bawaan sudah masuk akal, ubah hanya bila perlu):
   - **Siklus idle** (bawaan 3, 1-24): STB dianggap idle bila sebanyak ini checkpoint per jam berurutan terakhir tidak menaikkan total earning. Menggantikan "menit idle" yang lama (sudah dihapus).
   - **Batas hari (HH:MM)** (bawaan `07:15`): jam pergantian hari earning. "Pendapatan hari ini", ringkasan Telegram, dan peringkat IP dihitung dari batas ini.
   - **Zona waktu** (bawaan `Asia/Jakarta`, nama IANA): zona untuk batas hari dan jendela checkpoint. Nama tidak valid ditolak.
   - **Jendela checkpoint: menit mulai / menit akhir** (bawaan 20 / 30, 0-59, selisih minimal 5 menit: akhir - mulai >= 5, karena polling tiap 5 menit): checkpoint jam ini diambil dari polling sukses pertama dalam rentang menit ini.
   - Ringkasan Telegram tetap dikirim pukul 08.00 waktu server, tetapi melaporkan **hari yang sudah selesai** ("Pendapatan kemarin (07:15-07:15)"), bukan hari berjalan.
5. **Perbarui agen di semua STB ke 0.3.0** (agen lama tetap jalan, tetapi baru 0.3.0 melaporkan uuid baru dan menangani penghapusan STB). Bangun biner (11.3.1; `bash agent/build.sh` menghasilkan `dist/earnapp-agent-linux-arm64` dan `...-armv7`; bandingkan sha256 dengan `docs/RELEASE-CHECKSUMS.txt`), lalu dari mesin pemasang:
   ```bash
   bash agent/install-fleet.sh --hosts hosts.txt --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --reinstall --dry-run
   bash agent/install-fleet.sh --hosts hosts.txt --server ws://<TAILSCALE_IP>:3000/agent --token-file token.txt --reinstall --jobs 3
   ```
   `--reinstall` memasang ulang STB yang agennya sudah aktif (tanpanya dilewati); token per-STB dipertahankan (tanpa enroll ulang), `install.sh` me-restart agen otomatis dan mencetak `earnapp-agent version now running: 0.3.0`. Opsi lain: `--jobs N` (1-10), `--user`, `--tailscale`, `--password-file`/`--ask-password`, `--binary PATH` (armv7), `--timeout SEC`. Mulai dari 1-2 STB dulu, lalu sisanya.

**Mode perawatan (baru).** Detail STB -> tombol **Perawatan** (pilih menit 15-720, bawaan 60) untuk STB yang sengaja dimatikan/dipindah/diservis. Selama perawatan: tidak ada alert Telegram dan tidak ada perbaikan otomatis untuk STB itu, dan ia diberi lencana "Perawatan" di tabel. **Akhiri perawatan** mengakhirinya lebih cepat; saat habis/diakhiri dan STB masih `disconnected`/`offline`, alert dan perbaikan berjalan seperti kejadian baru. Mulai/akhir dicatat di Audit (`maintenance_start`/`maintenance_end`).

**Instal ulang EarnApp / uuid baru.** Bila EarnApp di STB diinstal ulang, perangkat mendapat uuid baru. Agen 0.3.0 melaporkannya sendiri; server mencatat riwayat uuid per STB (Audit `station_uuid_changed`), dan earning STB = jumlah selisih semua uuid-nya. uuid lama yang tertinggal di dashboard EarnApp menjadi "tidak terpetakan" tanpa alert; hapus manual di dashboard EarnApp bila mau. Bila uuid yang dilaporkan sudah dimiliki STB lain, laporan ditolak dan dicatat `station_uuid_conflict` di Audit.

**Hapus STB (permanen).** Detail STB -> **Hapus STB**: ketik nama STB persis. Opsi **Cabut agen dari STB juga** (STB harus online) mengirim preset `agent_uninstall`: agen menghapus dirinya (EarnApp tidak disentuh). Data STB (sampel, rollup, kejadian, riwayat IP/uuid, hasil perintah) dihapus; log Audit tetap. Agen yang masih terpasang ditolak server (kode 4403 "removed") lalu mencoba lagi tiap 10 menit, jadi cabut dari STB: `sudo bash uninstall.sh` atau massal `bash agent/install-fleet.sh --hosts hosts.txt --uninstall` (lihat PANDUAN-STB.md). Catatan: sesi terminal darurat (break-glass SSH) yang sedang terbuka tidak ditutup oleh penghapusan.

**Pembaruan rutin (cara umum).**
```bash
cd /opt/earnapp-management && sudo git pull
(cd server && sudo npm ci && sudo npm run build) && (cd web && sudo npm ci && sudo npm run build)
sudo systemctl restart earnapp-mgmt
```
Chrome: ubah tag di `deploy/.env` lalu `sudo docker compose pull && sudo docker compose up -d`. Agen di STB: bangun biner baru (11.3.1) dan jalankan `install-fleet.sh --reinstall` (token per-STB dipertahankan, **tanpa** enroll ulang; `install.sh` me-restart agen otomatis dan mencetak versi yang kini berjalan, `earnapp-agent version now running: <versi>`). Preset `update_agent` hanya untuk mahir: ia **tidak mengunduh apa pun**; ia menjalankan `/etc/earnapp-agent/update.sh` bila berkas itu ada (milik root, mode maksimal 0755 tanpa hak tulis grup/lainnya, berkas biasa, di folder milik root), kalau tidak ia hanya mencetak petunjuk. Contoh `update.sh` yang aman (tidak mengunduh; hanya memasang biner yang SUDAH Anda kirim sendiri ke `/root/earnapp-agent-new`, lalu memulai ulang layanan sesaat kemudian):
```bash
#!/bin/bash
set -eu
install -m 755 /root/earnapp-agent-new /usr/local/bin/earnapp-agent.new
mv -f /usr/local/bin/earnapp-agent.new /usr/local/bin/earnapp-agent
systemd-run --on-active=5 systemctl restart earnapp-agent
```
Berkas itu harus `chown root:root` dan `chmod 755`. Contoh ini belum diuji di STB. Setelah mengubah berkas deploy: `bash deploy/check.sh`.

### 12.4 Backup dan restore
Backup basis data (hasil: berkas `.db` bertanggal; salin ke luar VPS dan jadwalkan lewat cron/aaPanel):
```bash
sudo -u earnapp-mgmt sqlite3 /var/lib/earnapp-mgmt/earnapp.db ".backup '/var/lib/earnapp-mgmt/backup-$(date +%F).db'"
```
Restore:
```bash
sudo systemctl stop earnapp-mgmt
sudo cp backup-YYYY-MM-DD.db /var/lib/earnapp-mgmt/earnapp.db
sudo chown earnapp-mgmt:earnapp-mgmt /var/lib/earnapp-mgmt/earnapp.db
sudo rm -f /var/lib/earnapp-mgmt/earnapp.db-wal /var/lib/earnapp-mgmt/earnapp.db-shm
sudo systemctl start earnapp-mgmt
```
Yang juga perlu disimpan di tempat aman: `/etc/earnapp-mgmt.env`, `deploy/.env`, daftar nilai (bagian 2). Login Google ada di volume Docker `chrome-profile`; jika hilang, login ulang (9.4).

### 12.5 Glosarium
- **VPS**: komputer sewaan di internet. **SSH**: masuk ke komputer jarak jauh lewat teks.
- **DNS**: buku telepon internet (nama domain ke IP). **Cloudflare**: perantara di depan domain; **Cloudflare Access**: gerbang login sebelum halaman terbuka.
- **Tailscale**: jaringan pribadi antar perangkat Anda. **Exit node**: perangkat Tailscale yang dipakai sebagai pintu keluar internet.
- **Reverse proxy**: program di depan server yang meneruskan permintaan. **WebSocket**: sambungan dua arah yang tetap terbuka.
- **Nginx / Apache**: dua program web server yang bisa menjadi reverse proxy. **aaPanel**: panel web untuk mengelola server.
- **Docker / container / image / Compose**: kotak terisolasi untuk aplikasi / kotak yang berjalan / cetakan kotak / berkas resep beberapa kotak.
- **CDP**: protokol "setir jarak jauh" Chrome. **noVNC**: layar Chrome lewat browser.
- **systemd**: pengelola layanan Linux. **Env (file)**: berkas pengaturan rahasia. **ufw**: firewall sederhana.
- **TOTP**: kode 6 digit berganti tiap 30 detik dari aplikasi authenticator. **Enroll token**: kata sandi pendaftaran pertama sebuah STB.
- **STB**: kotak Armbian di lokasi. **Agen**: program kecil di STB yang melapor dan menjalankan perintah. **Preset**: perintah siap pakai di dashboard.
- **Wi-Fi backup / failover**: jalur jaringan cadangan STB.
