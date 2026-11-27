# Addendum Plan: integrasi skrip STB yang sudah terpasang, deteksi Wi-Fi backup, agen Go, panduan deployment

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Steps use checkbox syntax. Original plan: `docs/superpowers/plans/2026-11-27-earnapp-management.md` (Tasks 1-18 done except 2-5). Spec: `docs/superpowers/specs/2026-11-27-earnapp-management-design.md`.

**Goal:** (1) Perintah dari web memakai skrip yang SUDAH terpasang di tiap STB (`wifiid-stb`, `stb-net-setup`, `wifi-qc`); (2) web mendeteksi STB yang online tetapi memakai Wi-Fi backup; (3) agen Go (Task 2-5 plan asli) selesai dan sesuai skrip itu; (4) panduan deployment untuk orang awam (nginx/Apache, Docker, instalasi per STB).

**Sumber fakta:** skrip di `skrip-yang-sudah-terpasang/` (analisis lengkap di bagian "Fakta skrip STB" di bawah). Jangan mengubah dua skrip itu.

**Toolchain lokal:** Go 1.27.4 terpasang LOKAL di `C:/laragon/www/earnapp-management/.tools/go-extract/go/bin` (git-ignored, checksum diverifikasi). Pakai: `export PATH="/c/laragon/www/earnapp-management/.tools/go-extract/go/bin:$PATH"` di Git Bash. Tes yang butuh Linux (PTY, systemctl) memakai build tag `//go:build linux` dan diverifikasi dengan `GOOS=linux GOARCH=arm64 go vet ./...` + `go build`; tes unit murni (parser, queue, link, WebSocket) dijalankan native di Windows.

## Fakta skrip STB (hasil analisis; binding untuk tugas di bawah)

`/usr/local/bin/wifiid-stb` (root; main() butuh root). Perintah NON-interaktif yang aman dipakai dari web: `--status`, `--login`, `--resume`, `--renew-ip [1-5]`, `--check-vouchers`, `--voucher-list`, `--voucher-use ID`, `--bk-diag`, `--bk-primary`, `--bk-switch [menit]`, `--bk-test`, `--telegram-test`, `--profiles`. Tanpa argumen = menu interaktif (JANGAN dipakai dari web). Perintah yang menunggu input (`--configure`, menu) dilarang. Opsi `-P NAMA` memilih profil.
- Direktori: `/etc/wifiid-stb/` (mode 700). `active_profile` = nama profil aktif. Profil di `/etc/wifiid-stb/profiles/<profil>/` berisi file teks satu nilai: `ssid` (SSID UTAMA), `bk_ssid` (SSID cadangan), `bk_conn` (nama profil NM cadangan), `stb_id`, `variant`, `iface` (default wlan0), `interval`, `backup_conn` (failover antar-interface), dll. Flag file: `backup.active` (isi: epoch mulai; ada = STB SEDANG memakai Wi-Fi cadangan satu radio), `failover.active` (ada = trafik dialihkan ke `backup_conn` lain mis. USB/LAN), `backup.reason` (alasan teks), `backup.hold` (epoch; tahan di backup), `autologin.paused` di `/etc/wifiid-stb/`. Service per profil: `wifiid-stb@<profil>.service`. Log: `/etc/wifiid-stb/wifiid.log`.
- Metrik rute: utama wlan0 = 100, backup 700, demoted 900 (`METRIC_*`). `stb-net-setup.sh`: `usb-tether` metric 50 (HP tethering USB; jalur perawatan, utama selama tercolok), `eth0-lan` metric 200.
- Deteksi backup yang dipakai skrip sendiri: `[[ -f backup.active ]]`, SSID aktif = `nmcli -g GENERAL.CONNECTION device show wlan0` / `bk_cur_ssid`; `status()` mencetak "[SEDANG MEMAKAI CADANGAN]" dan "[FAILOVER AKTIF ...]".
- `--renew-ip` (profil WMS-click saja, gagal bila `backup.active`): logout, putus, MAC acak, login ulang, sampai IP publik berubah; membekukan daemon ±4 menit; berguna untuk "IP kembar". `--bk-switch` memindah STB ke Wi-Fi backup (koneksi bisa putus sesaat; agent akan reconnect lewat Tailscale); `--bk-primary` meminta kembali ke utama.
- `/usr/local/sbin/stb-net-setup check|qc|migrate|identity|rollback` dan `/usr/local/sbin/wifi-qc` (uji Wi-Fi, read-only, ±1 menit). `stb-net-setup identity`/`migrate`/`rollback` MENGUBAH jaringan: tidak dijadikan preset.
- Skrip STB punya bot Telegram sendiri (`--telegram-set`) yang mengirim pesan pindah-ke-backup. Sistem kita mengirim notifikasi terpisah (opsional via Pengaturan).
- Isi `--status` dan `--voucher-list` tidak mencetak password voucher; `--status` mencetak `landing.url` (bisa berisi session id wifi.id): tampilkan sebagai teks saja.

## Keputusan desain (call saya)
- Agen mengumpulkan `link` (bagian bawah) dan server MENURUNKAN `linkMode` (`primary|backup_wifi|failover|tether|wired|unknown`); keputusan di server supaya aturan bisa diubah tanpa memperbarui 45 STB.
- Preset sekarang berkelompok (kategori + tingkat bahaya) dan agen memetakan nama preset → perintah tetap (tidak ada string bebas dari server untuk preset).
- "Online tapi pakai Wi-Fi backup" = peringatan informatif (bukan outage): tidak memicu perbaikan otomatis, memakai badge/filter/KPI + notifikasi Telegram opsional.

## Kontrak data baru
`Sample.link` (opsional; objek):
```
link: {
  iface: string|null,            // interface Wi-Fi/LAN yang dipakai default route (mis. wlan0)
  ssid: string|null,             // SSID aktif (iw dev <iface> link / nmcli), null bila kabel
  default_iface: string|null,    // interface default route dengan metric terendah
  default_metric: number|null,
  tether: boolean,               // default_iface bertipe rndis_host/cdc_ether/cdc_ncm/ipheth
  wifiid: null | {               // null bila /etc/wifiid-stb tidak ada
    profile: string|null, primary_ssid: string|null, backup_ssid: string|null,
    stb_id: string|null, backup_active: boolean, failover_active: boolean,
    reason: string|null, hold_until: number|null /* epoch ms */, paused: boolean
  }
}
```
Server: `deriveLinkMode(link): 'backup_wifi'|'failover'|'tether'|'wired'|'primary'|'unknown'` dengan prioritas: backup_wifi bila `wifiid.backup_active` ATAU (`ssid` == `wifiid.backup_ssid` dan `ssid` != `wifiid.primary_ssid`); lalu failover bila `wifiid.failover_active`; lalu tether bila `tether`; lalu wired bila `default_iface` diawali `eth`/`en` (bukan tether); lalu primary bila ada ssid atau default_iface; selain itu unknown. Perubahan mode dicatat sebagai event server `link_mode` (detail `"primary→backup_wifi"`).

## Daftar preset baru (nama kunci tetap; agen memetakan ke perintah)
Kategori **EarnApp**: `restart_earnapp` (caution), `earnapp_status` (`earnapp status`), `earnapp_log` (journalctl -u earnapp -n 200 --no-pager).
Kategori **WiFi.id**: `wifiid_status` (`wifiid-stb --status`), `wifiid_login` (`wifiid-stb --login`), `wifiid_resume` (`wifiid-stb --resume`), `wifiid_renew_ip` (`wifiid-stb --renew-ip 3`, caution: ±1-4 menit, ganti IP publik), `wifiid_service_restart` (`systemctl restart "wifiid-stb@$(cat /etc/wifiid-stb/active_profile 2>/dev/null || echo default).service"`, caution), `wifiid_vouchers` (`wifiid-stb --voucher-list`), `wifiid_check_vouchers` (`wifiid-stb --check-vouchers`).
Kategori **Wi-Fi backup**: `bk_diag` (`wifiid-stb --bk-diag`), `bk_primary` (`wifiid-stb --bk-primary`), `bk_switch` (`wifiid-stb --bk-switch 10`, high: pindah ke backup 10 menit, koneksi bisa putus sesaat).
Kategori **Jaringan**: `net_check` (`stb-net-setup check`), `wifi_qc` (`wifi-qc`, timeout 120 s), `tailscale_status` (`tailscale status --self=true --peers=false`).
Kategori **Sistem**: `status` (uptime, load, suhu, df, free), `reboot` (high), `restart_tailscale` (caution), `update_agent` (caution).
Tingkat bahaya: `none` | `caution` | `high`; `high` selalu memakai konfirmasi ketik (juga untuk 1 target di UI).

---

### Task 19: Server — deteksi mode jaringan (Wi-Fi backup) dan preset baru

**Files:**
- Modify: `server/src/protocol.ts` (Sample.link opsional + zod), `server/src/commands/presets.ts`, `server/src/api/types.ts`, `server/src/api/overview.ts`, `server/src/api/routes.ts` (`/api/presets`), `server/src/wiring.ts` / `server/src/alerts/engine.ts` (notifikasi), `server/src/ingest/ws.ts`
- Create: `server/src/analytics/linkMode.ts`, `server/src/db/migrations/007_link.sql`
- Test: `server/test/linkMode.test.ts`, `server/test/presets.test.ts`, tambahan di `server/test/api.test.ts`, `server/test/ingest.test.ts`, `server/test/e2e.test.ts`

**Interfaces:**
- Produces: `deriveLinkMode(link: Link | null | undefined): LinkMode` (prioritas di "Kontrak data baru"); migrasi 007: `station_link(station_id PRIMARY KEY REFERENCES stations(id), ts INTEGER, mode TEXT, ssid TEXT, primary_ssid TEXT, backup_ssid TEXT, default_iface TEXT, reason TEXT, since_ts INTEGER, link_json TEXT)` dan `link_history(id, station_id, from_ts, to_ts, mode, ssid, reason)` + indeks `(station_id, from_ts)`; `PRESETS: {name,label,category,danger,description}[]`, `PRESET_LABELS` tetap diekspor (kompat), `isPreset`, `presetDanger(name)`; `GET /api/presets` mengembalikan `{labels, presets}`; `StationRow` + `linkMode`, `linkSsid`, `linkSince`; `Kpis.backupCount`; `Overview.warnings: {name,kind:'backup_wifi'|'failover',since,ssid,reason}[]`; `StationDetail.linkHistory`.
- Konsumsi: Sample/ingest (Task 6), overview (Task 14), AlertEngine (Task 10), dispatcher (Task 12).

- [ ] **Step 1: Tes gagal.** `linkMode.test.ts`: `backup_active:true` → backup_wifi; ssid==backup_ssid && ssid!=primary_ssid → backup_wifi walau flag belum ada; ssid==primary_ssid==backup_ssid → primary; `failover_active` → failover (jika bukan backup_wifi); `tether:true` → tether; `default_iface:'eth0'` tanpa ssid → wired; ssid terisi tanpa wifiid → primary; `null`/undefined → unknown; prioritas backup_wifi > failover > tether. `ingest.test.ts`: sampel dengan `link` disimpan ke `station_link` dan transisi primary→backup_wifi menulis satu baris `link_history` + event `link_mode`; sampel TANPA `link` (agen lama) tidak merusak dan tidak mengubah mode; link malformed ditolak zod tanpa menutup koneksi (diabaikan, sampel tetap diterima). `presets.test.ts`: semua nama di "Daftar preset baru" ada, kunci `restart_earnapp`,`reboot`,`status`,`earnapp_log`,`update_agent`,`restart_tailscale` tetap ada, `presetDanger('bk_switch')==='high'`, `isPreset('toString')===false`, tiap preset punya label Indonesia dan kategori. `api.test.ts`: `/api/presets` mengembalikan `labels` dan `presets`; `/api/overview` menyertakan `linkMode`, `backupCount`, `warnings` untuk stasiun backup dan TIDAK menandai stasiun tanpa data link. `e2e.test.ts`: agen simulasi kirim `link` backup → overview `backupCount:1`, warning, satu pesan Telegram "Wi-Fi backup" (digabung bila >=5), kembali primary → pesan pulih; status stasiun tetap `earning` (bukan outage) dan TIDAK ada perbaikan otomatis.
- [ ] **Step 2: Jalankan** `cd server && npx vitest run --pool=forks test/linkMode.test.ts test/presets.test.ts` → FAIL.
- [ ] **Step 3: Implementasi** sesuai Interfaces. Notifikasi: `AlertEngine` mendapat `reportLink(station, mode, ssid?)` dengan aturan yang sama seperti masalah lain (debounce/penggabungan ≥5/dedupe, pesan "pindah ke Wi-Fi backup" dan "kembali ke jalur utama"), dikendalikan setting `notify_backup_wifi` (default `1`) di `GET/PUT /api/settings`. `link` kadaluarsa: bila sampel terakhir > 5 menit, mode diperlakukan `unknown` di overview (stasiun offline tidak ditampilkan sebagai backup). Retensi: `link_history` 1 tahun.
- [ ] **Step 4: Jalankan** seluruh suite server dan `npx tsc --noEmit` → PASS.
- [ ] **Step 5: Commit** `feat(server): link mode detection (wifi backup) and categorized presets`.

### Task 20: Web — tampilan Wi-Fi backup dan preset berkelompok

**Files:**
- Modify: `web/src/types.ts`, `web/src/components/{KpiRow,StationGrid,StationTable,AttentionStrip,SelectionBar}.tsx`, `web/src/pages/{Overview,StationDetail,Commands}.tsx`, `web/src/components/PresetPicker.tsx`, `web/src/styles.css`, `web/src/types.test.ts`
- Create: `web/src/components/WarningStrip.tsx`, `web/src/components/LinkBadge.tsx`
- Test: `web/src/components/overview.test.tsx`, `web/src/pages/pages.test.tsx`

**Interfaces:**
- Konsumsi: `Overview.warnings`, `StationRow.linkMode/linkSsid/linkSince`, `Kpis.backupCount`, `GET /api/presets {labels, presets}`, `StationDetail.linkHistory` (Task 19).
- Produces: `LinkBadge({mode, ssid})`; `WarningStrip({warnings, onSelect})`; `PresetPicker` dengan `<optgroup>` per kategori dan penanda bahaya; filter chip `Wi-Fi backup N`.

- [ ] **Step 1: Tes gagal.** Overview: KPI "Pakai backup" menampilkan `backupCount`; tile kisi untuk stasiun backup punya `data-link="backup_wifi"` dan aria-label memuat "Wi-Fi backup"; chip "Wi-Fi backup 2" hanya menampilkan baris backup; kolom tabel "Jaringan" menampilkan badge + SSID (teks, bukan hanya warna); `WarningStrip` tampil hanya bila ada warning dan klik memilih stasiun; stasiun `primary` tidak menampilkan badge; tipe drift test mencakup `LinkMode` dan field baru. Commands/Overview: `PresetPicker` mengelompokkan per kategori (urutan EarnApp, WiFi.id, Wi-Fi backup, Jaringan, Sistem), preset `high` diberi penanda dan SELALU membuka ConfirmBulk/konfirmasi ketik bahkan untuk 1 target; preset `caution` memunculkan peringatan teks singkat (deskripsi dari server). StationDetail: bagian "Jaringan" menampilkan mode, SSID aktif, SSID utama/backup, alasan, dan riwayat pindah jalur (tabel dari `linkHistory`).
- [ ] **Step 2: Jalankan** `cd web && npm test` → FAIL.
- [ ] **Step 3: Implementasi.** Teks Indonesia; badge: biru "Backup Wi-Fi" (outline pada tile, bukan mengganti warna status), kuning "Failover", abu "Tethering USB", polos untuk primary; semua string server dirender sebagai teks.
- [ ] **Step 4: Jalankan** `npm test`, `npx tsc --noEmit`, `npx vite build` → PASS.
- [ ] **Step 5: Commit** `feat(web): wifi backup visibility and grouped presets`.

### Task 2 (amandemen): Agen Go — kolektor metrik + `link`
Plan asli Task 2 berlaku. Tambahan: `collect.Link(ctx, run Runner) *Link` yang mengisi objek `link` di "Kontrak data baru" TANPA dependensi baru: parse `ip -4 route show default` (interface + metric terendah), `iw dev <iface> link` (baris `SSID: ...`) dengan fallback `nmcli -t -g GENERAL.CONNECTION device show <iface>`, deteksi tether via `/sys/class/net/<if>/device/driver` basename ∈ {rndis_host,cdc_ether,cdc_ncm,ipheth}, dan pembacaan file `/etc/wifiid-stb/active_profile` + `/etc/wifiid-stb/profiles/<p>/{ssid,bk_ssid,stb_id}` + keberadaan `backup.active`, `failover.active`, isi `backup.reason`, `backup.hold` (epoch detik → ms), `/etc/wifiid-stb/autologin.paused`. Semua parser murni menerima teks (tes tabel dengan fixture dari output nyata di "Fakta skrip STB"): `ParseDefaultRoute(text) (iface string, metric int, ok bool)`, `ParseIwLink(text) (ssid string, ok bool)`, `ReadWifiidState(fs fs.FS, now func() time.Time) *WifiidState` (fs.FS memudahkan tes), `LinkOf(...)`. File hilang → field null/false, tidak error. Sample.ts dan semua `ts` = epoch MILIDETIK (lihat plan asli).

### Task 3, 4 (amandemen)
Plan asli berlaku (queue disk, klasifikasi event, WebSocket, reconnect). Tambahan wajib dari review akhir: alur enroll per-STB (`enrolled` frame → simpan token ke `/etc/earnapp-agent/state` mode 600 dan pakai seterusnya; token enroll dari env hanya untuk hello pertama), close code 4401 TIDAK hot-loop (backoff 30 s tetap, log jelas), close code 4000 'replaced' backoff 30 s, `ts` epoch ms, antrean dikuras sebelum sampel hidup.

### Task 5 (amandemen): Agen Go — eksekusi preset sesuai skrip terpasang
Plan asli berlaku (RunShell, PTY, batas output). `Presets` menjadi peta lengkap dari "Daftar preset baru" ke perintah shell TETAP (konstanta; tidak ada interpolasi dari server). Semua perintah dijalankan `bash -lc` sebagai root dengan timeout default 60 s (`wifi_qc` 120 s, `wifiid_renew_ip` 300 s, `update_agent` 120 s) dan `PATH` yang memuat `/usr/local/sbin:/usr/local/bin`. Tes: tiap kunci preset terdaftar dan tidak kosong; tidak ada preset yang memanggil perintah interaktif (`wifiid-stb` tanpa argumen, `--configure`, menu) atau skrip berbahaya (`stb-net-setup migrate|identity|rollback`) — tes memeriksa teks peta; `status` memakai `uptime`, `/proc/loadavg`, suhu thermal, `df -h /`, `free -m`; `RunPreset("nope")` error; preset `reboot` memakai `systemctl reboot` setelah menulis hasil ke antrean (jeda 3 s) supaya `cmd_result` terkirim dulu.

### Task 21: Dokumentasi deployment orang awam + Apache + instalasi massal STB

**Files:**
- Create: `docs/PANDUAN-DEPLOYMENT.md`, `deploy/apache-aapanel.conf`, `agent/install-fleet.sh`, `docs/PANDUAN-STB.md`
- Modify: `deploy/README.md` (arahkan ke panduan baru), `deploy/check.sh`, `agent/install.sh` (opsi `--skip-if-installed`, deteksi skrip `wifiid-stb` dan peringatan bila tidak ada)
- Test: `deploy/check.sh`

**Interfaces:** Konsumsi file deploy yang ada (compose, unit, nginx snippet, install.sh, gen-auth). Produces: `agent/install-fleet.sh --hosts FILE --server URL --token-file FILE [--user root] [--jobs 5] [--dry-run]` (membaca daftar host Tailscale per baris `nama-host[,station]`, menyalin biner agen + install.sh lewat `tailscale ssh`/`scp`, menjalankan `install.sh`, melaporkan ringkasan sukses/gagal per host, tidak pernah mencetak token); `deploy/apache-aapanel.conf` (snippet reverse proxy Apache dengan WebSocket: `ProxyPass`/`ProxyPassReverse` + `RewriteRule` ke `ws://` untuk `/live`, `/terminal/`, `/breakglass/`, `/agent`, header `X-Forwarded-*`, `ProxyTimeout >= 3600` untuk jalur WS dan `/api/commands`, `ProxyPreserveHost On`, `flushpackets=on` untuk NDJSON).

Isi panduan (bahasa Indonesia, nada untuk orang awam, langkah demi langkah bernomor, setiap perintah dalam blok kode dengan penjelasan apa fungsinya dan hasil yang benar; istilah teknis dijelaskan saat pertama muncul; kotak "Jika gagal"): (1) gambaran besar + diagram teks; (2) persiapan: domain, Cloudflare, Tailscale, daftar nilai yang harus dicatat; (3) menyiapkan VPS: update, swap, user, firewall; (4) memasang Node.js, build server + web; (5) file env + `gen-auth`; (6) systemd; (7) reverse proxy — Bagian A aaPanel + Nginx (klik demi klik di panel dan versi manual), Bagian B aaPanel + Apache (klik demi klik dan versi manual, aktifkan `proxy`, `proxy_http`, `proxy_wstunnel`, `rewrite`, `headers`), Bagian C Nginx/Apache tanpa aaPanel; (8) Cloudflare DNS, SSL, WebSocket, Cloudflare Access, hanya IP Cloudflare ke 80/443; (9) DOCKER: apa itu Docker (analogi), memasang Docker + Compose, mengisi `deploy/.env`, `docker compose up -d`, login Google SEKALI lewat noVNC lewat Tailscale (exit node bila Google menantang), memeriksa CDP, memilih penyedia sesi di Pengaturan, cara memperbarui/mematikan, penggunaan RAM; (10) login pertama ke web (TOTP), enroll token; (11) INSTALASI SKRIP DI SETIAP STB: Bagian 1 prasyarat (STB Armbian + Tailscale + EarnApp), Bagian 2 skrip yang sudah ada (`install-wifiid-stb.sh`, `stb-net-setup.sh` — urutan, jangan diulang jika sudah), Bagian 3 memasang agen: bangun biner arm64 (`GOOS=linux GOARCH=arm64`), satu STB (`install.sh`), banyak STB (`install-fleet.sh`), memeriksa di dashboard, nama STB dan pencocokan uuid EarnApp (`earnapp showid`), Bagian 4 contoh preset yang terpasang (tabel preset ↔ perintah skrip), Bagian 5 Wi-Fi backup di dashboard (cara membaca badge); (12) uji akhir (checklist), pemecahan masalah (FAQ gejala→penyebab→solusi), pembaruan, backup/restore, glosarium. `docs/PANDUAN-STB.md` = ringkasan 1 halaman untuk teknisi.

- [ ] **Step 1: Tulis `deploy/check.sh` assertion dulu (FAIL):** `deploy/apache-aapanel.conf` memuat `ProxyPass`, `RewriteRule .* ws://` (atau `ws://` upgrade rule), `proxy_wstunnel`-terkait komentar modul, `ProxyTimeout` >= 3600, `X-Forwarded-Proto`, `flushpackets=on` untuk `/api/commands`; `agent/install-fleet.sh`: `bash -n`, `--help` exit 0 memuat `--hosts`,`--server`,`--token-file`,`--dry-run`, tanpa opsi wajib → exit non-zero, dry-run tidak menjalankan ssh (stub `ssh`/`scp`/`tailscale` di PATH yang menulis ke file log; assert log kosong) dan MASKING token di output; `docs/PANDUAN-DEPLOYMENT.md` memuat judul bagian untuk nginx, Apache, Docker, dan STB serta tiap perintah penting (`docker compose up -d`, `install-fleet.sh`, `proxy_wstunnel`) dan TIDAK memuat `HOST=0.0.0.0` maupun `ufw allow 80` tanpa `from`; semua env var yang disebut panduan ada di `server/src/config.ts`; semua nama preset di tabel panduan ada di `PRESETS` (server/src/commands/presets.ts, dicek dengan grep).
- [ ] **Step 2: `bash deploy/check.sh` → FAIL** (59+ file belum ada).
- [ ] **Step 3: Tulis berkas** sesuai Interfaces dan isi panduan.
- [ ] **Step 4: `bash deploy/check.sh` → PASS**; `bash -n` semua skrip.
- [ ] **Step 5: Commit** `docs(deploy): beginner deployment guide, apache snippet, fleet installer`.

### Task 22: Integrasi akhir agen Go ↔ server, review akhir
- [ ] **Step 1:** Uji integrasi lokal: bangun agen native Windows (`go build -o agent.exe ./cmd/agent` hanya untuk uji dengan `COLLECT_FAKE=1` yang memakai fixture bukan `/proc`), jalankan server e2e yang ada dengan agen Go sungguhan sebagai proses anak (`server/test/e2e-go.test.ts`, di-skip otomatis bila `.tools/go` tidak ada): hello+enroll → sampel muncul di overview; kirim perintah preset `status` → hasil kembali; putus-sambung memantulkan antrean; `ts` epoch ms.
- [ ] **Step 2:** `GOOS=linux GOARCH=arm64 go build -o dist/earnapp-agent-linux-arm64 ./cmd/agent` + `go vet`; catat checksum di `docs/PANDUAN-STB.md`.
- [ ] **Step 3:** Jalankan seluruh suite (server, web, agent `go test ./...` native, `deploy/check.sh`), perbarui `docs/superpowers/notes/e2e-checklist.md` dengan langkah uji di STB nyata untuk Wi-Fi backup (pakai `wifiid-stb --bk-switch 5` dan `--bk-primary`).
- [ ] **Step 4:** Review akhir seluruh cabang (opus) untuk scope baru, satu gelombang perbaikan, satu re-review.
- [ ] **Step 5: Commit** hasil akhir.
