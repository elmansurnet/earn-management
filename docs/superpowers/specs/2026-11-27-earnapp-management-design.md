# EarnApp Management — Design

Status: draft untuk ditinjau pemilik. Poin bertanda **(call saya)** adalah keputusan saya, bukan kesepakatan dengan pemilik, dan boleh diubah.

## 1. Maksud dan alasan

Pemilik menjalankan ±45 STB HG680-P (Armbian Trixie minimal, Tailscale, EarnApp) di satu lokasi, internet wifi.id (WMS), tiap STB punya IP publik dinamis sendiri. Dashboard EarnApp bawaan tidak menunjukkan kesehatan STB, riwayat IP, penyebab putus, atau cara memperbaikinya. Tujuan: satu web (hanya dipakai pemilik) untuk memantau semua STB, mengoptimalkan earning, dan mengendalikan STB (satu, beberapa, semua) lewat perintah terminal.

## 2. Tujuan, non-tujuan, anti-tujuan

Tujuan
- Per STB: load CPU, suhu, uptime STB, uptime koneksi EarnApp, EarnApp hidup/mati, earning/idle, IP lokal, IP publik.
- Agregat: IP publik paling menghasilkan, STB yang berbagi IP publik yang sama, penyebab dugaan saat STB putus dari EarnApp.
- Kendali: daftar perintah siap pakai dan terminal bebas, ke satu STB / pilihan / semua.
- Peringatan: tampil di dashboard dan dikirim ke Telegram.
- Perbaikan EarnApp yang putus: manual dan otomatis.

Non-tujuan
- Multi-user, peran, atau akses orang lain.
- Cashout atau aksi apa pun pada akun EarnApp (hanya baca).
- Mengelola layanan selain EarnApp dan Tailscale di STB.

Anti-tujuan (gagal walau "jalan")
- Cookie atau token EarnApp bocor (setara akses saldo).
- Port debug Chrome atau terminal bebas terbuka ke internet.
- Perbaikan otomatis yang berputar tanpa henti atau mereboot semua STB sekaligus saat masalahnya internet.
- Data hilang saat STB putus.

## 3. Batasan

- VPS: 4 GB RAM (±2 GB sudah terpakai website lain), 4 core Ryzen 9 9950X, Singapore, aaPanel (nginx), DNS Cloudflare.
- STB: HG680-P (arm64, 2 GB RAM), Armbian Trixie, systemd.
- Login EarnApp memakai Google. Pemilik ingin Docker Chrome di VPS, plus opsi tempel cookie manual.
- Dashboard hanya diakses pemilik.

## 4. Pendekatan yang dipertimbangkan

- A. Agent di STB (push via WebSocket). Data tidak hilang saat putus (antrean lokal), perintah massal cepat, tanpa kunci SSH root di server. Minus: perlu memasang agent di 45 STB.
- B. Tanpa agent, server menarik lewat SSH Tailscale. Tanpa instalasi, tapi data kosong saat STB putus, penyebab tidak tercatat, 45 sesi SSH per siklus, server memegang kunci root.
- **C (dipilih pemilik)**: A ditambah SSH Tailscale sebagai jalur darurat bila agent macet.

Sumber data EarnApp: dashboard `GET /dashboard/api/devices` mengembalikan per perangkat `uuid, title, rate, earned, earned_total, country, ips[], uptime (ms, sesi koneksi berjalan, 0 bila putus), total_uptime`. `ips` hanya daftar tanpa timestamp. Diverifikasi langsung di akun pemilik (56 perangkat, termasuk bukan-STB).

## 5. Arsitektur

```
STB (Go agent) --WebSocket via Tailscale--> VPS: server (Node/TS)
                                              |-- SQLite (WAL)
                                              |-- EarnApp poller --(CDP / cookie)--> earnapp.com/dashboard/api
                                              |-- Telegram bot (keluar saja)
                                              '-- HTTP+WS ke browser (via nginx aaPanel + Cloudflare Access)
Docker: Chrome (profil permanen, CDP hanya di jaringan internal Docker)
Darurat: tombol "SSH darurat" -> tailscale ssh ke STB (di luar agent)
```

Pilihan teknologi **(call saya)**
- Server: Node.js + TypeScript (Fastify, `ws`, `better-sqlite3`, Playwright untuk CDP). Alasan: Playwright paling matang di Node, satu bahasa dengan UI.
- Database: SQLite mode WAL. Alasan: ±3 tulis/detik, RAM Postgres tidak sepadan.
- Agent: Go, binary statis arm64. Alasan: beberapa MB, hampir tanpa RAM, PTY mudah.
- UI: React + Vite + TypeScript, xterm.js untuk terminal, disajikan statis oleh server.
- Chrome: image `linuxserver/chromium` atau setara, batas memori 1 GB, noVNC hanya lewat Tailscale.

## 6. Perilaku

### 6.1 Agent (per STB)
- Kirim sampel tiap 15 dtk: `cpu_pct, temp_c, uptime_s, local_ip, earnapp_active (systemd), earnapp_since_s (waktu aktif unit)`. IP publik dicek tiap 60 dtk (dua penyedia cadangan); perubahan IP dicatat sebagai event.
- Catat event lokal: restart/stop service EarnApp, error DNS, link turun/naik, Tailscale turun/naik, OOM/kill, reboot, suhu ≥ 70 °C. Antrean disimpan di disk (maks 5 MB, buang yang tertua) dan dikirim ulang setelah tersambung.
- `earnapp showid` sekali saat start, dikirim di `hello` sebagai `earnapp_uuid`. Inilah pemetaan STB ↔ perangkat dashboard.
- Terima perintah (preset atau shell) dan sesi PTY. Berjalan sebagai root.
- Koneksi keluar saja, otentikasi dengan token per STB.

Alur enroll (ditambahkan pada final review)
- Pemilik memilih sendiri enroll token dan mengisinya di Pengaturan (hanya hash yang disimpan). Installer menulisnya sebagai `TOKEN` agent.
- `hello` pertama dengan enroll token untuk nama STB yang belum terdaftar: server membuat token acak per STB (≥ 32 byte, base64url), menyimpan hanya hash-nya, dan membalas `{t:'enrolled', token}`. Agent menyimpannya di `/etc/earnapp-agent/state` (mode 600, direktori mode 700) dan memakainya untuk setiap `hello` berikutnya.
- Enroll token **tidak** mengautentikasi STB yang sudah terdaftar (tutup 4401), kecuali pemilik menekan "Izinkan enroll ulang" untuk STB itu (`POST /api/stations/:name/reenroll`, CSRF, diaudit), yang menghapus hash token sehingga enroll berikutnya menerbitkan token baru.
- Agent: tutup 4401/4400 = jangan menyambung ulang cepat (backoff panjang). Hasil perintah dan data PTY hanya diterima dari STB yang dituju.
- Satuan waktu protokol: `ts` = epoch milidetik; `uptime_s`, `earnapp_since_s` = detik (durasi).

### 6.2 Status STB (diturunkan server)
- `offline`: tidak ada sampel ≥ 60 dtk.
- `disconnected` (putus EarnApp): STB online dan (dashboard `uptime == 0` pada 2 polling berturut-turut ATAU `earnapp_active == false`).
- `idle`: terhubung tapi `earned` dashboard tidak naik selama ambang (default 90 menit, bisa diatur **(call saya)**; dashboard memperbarui earning per jam jadi ambang lebih kecil akan berisik. Divalidasi dengan data nyata).
- `earning`: selain itu.

### 6.3 EarnApp poller
- Tiap 5 menit ambil `/devices`. Simpan snapshot `earned`, `uptime`, `ips`.
- Penyedia sesi bisa ditukar di Pengaturan: `chrome-cdp` (fetch dijalankan di dalam halaman dashboard, server tak memegang cookie) atau `manual-cookie` (cookie ditempel, dienkripsi saat disimpan). Status "sesi valid / kedaluwarsa" tampil di dashboard dan memicu alert Telegram saat kedaluwarsa.
- Mode hemat RAM: Chrome boleh menyala berkala, menyalin cookie via CDP, lalu mati; backend memanggil API dengan cookie itu. Hanya diaktifkan bila uji menunjukkan cookie saja cukup (belum diuji).

### 6.4 IP
- Riwayat IP publik per STB dari agent (timestamp tepat).
- Earning per IP = selisih `earned` tiap interval polling dialokasikan ke IP aktif STB itu; bila IP berganti dalam interval, dibagi proporsional waktu. Peringkat 7 hari.
- IP kembar = dua STB atau lebih dengan IP publik sama pada saat yang sama (dari agent, bukan dari `ips[]` dashboard).

### 6.5 Penyebab putus
Saat `disconnected` atau `offline`, server menilai event agent pada ±10 menit sebelumnya dengan urutan prioritas: reboot/uptime reset → link turun → DNS gagal → Tailscale turun → service EarnApp berhenti/OOM → IP berubah → suhu tinggi → tidak diketahui. Hasilnya `cause` + bukti (event terkait) disimpan di riwayat putus.

### 6.6 Peringatan Telegram
- Pesan saat masalah muncul dan saat pulih; ringkasan earning harian.
- Penggabungan: ≥ 5 STB bermasalah dalam 2 menit menjadi satu pesan "N STB offline/putus".
- Bot hanya merespons chat ID pemilik. Tanpa tombol aksi di Telegram (versi awal).

### 6.7 Perbaikan
- Tangga: restart EarnApp → tunggu 5 menit → reboot STB → alert. Maks 3 percobaan per 24 jam per STB, jeda 10 menit.
- Diagnosa dulu: bila penyebab `link turun` / `DNS` / internet mati di seluruh lokasi, perbaikan otomatis ditahan (restart tak berguna) dan hanya alert.
- Otomatis bisa dinyalakan per STB, per grup, atau global, plus tombol pemadam darurat. Manual: "Perbaiki sekarang" per STB atau massal, tangga sama.

### 6.8 Perintah
- Preset: restart EarnApp, reboot, cek status, ambil log EarnApp, update agent, restart Tailscale.
- Terminal bebas: satu STB = sesi PTY interaktif; banyak STB = satu baris perintah, hasil per STB.
- Massal: concurrency 10, timeout 30 dtk (bisa diubah per perintah), hasil per STB. Konfirmasi dengan mengetik jumlah STB tujuan bila > 1.
- Semua perintah (siapa, STB mana, isi, hasil, waktu) masuk log audit.

### 6.9 Keamanan
- Login password + TOTP, sesi cookie HttpOnly, CSRF, batas percobaan login. Cloudflare Access (hanya email pemilik) di depan domain.
- Port CDP Chrome dan noVNC tidak pernah dipublikasikan.
- Secret (cookie EarnApp, token bot, token agent) disimpan terenkripsi, kunci dari env.

### 6.10 UI
Tata letak yang dipilih pemilik: kisi di atas, tabel di bawah, dengan perbaikan UX. Mockup: `.superpowers/brainstorm/2026-1795782892/content/overview-combined-v2.html`. Halaman: Ringkasan (KPI, jalur "Perlu perhatian", peta STB, kartu IP, tabel), Detail STB (grafik, riwayat IP dan putus, aksi, terminal), IP & Earning, Perintah (preset, terminal, log audit), Pengaturan (penyedia sesi, Telegram, aturan perbaikan, ambang).

## 7. Data dan retensi
Sampel mentah 7 hari, ringkasan per jam 1 tahun. Event, riwayat IP, riwayat putus, audit: disimpan 1 tahun.

## 8. Diserahkan ke pembangun
Skema tabel dan nama kolom, format pesan protokol agent, struktur folder, pustaka kecil, pemformatan tampilan.

## 9. Belum pasti
- Apakah cookie sesi saja cukup tanpa Chrome hidup (diuji di tugas poller).
- Frekuensi pembaruan `earned` di dashboard menentukan ambang idle (diuji dengan data nyata).
- Login Google dari IP VPS bisa ditantang; mitigasi: login lewat exit node Tailscale rumah.
- Endpoint `device_statuses` belum dipahami; tidak dipakai.
