# Desain Update 2 — earning per jam, batas hari, idle per siklus, re-ID EarnApp, mode perawatan, hapus STB, hardening dependensi

Tanggal: 2026-12-01. Status: keputusan desain DISETUJUI pemilik (lihat `docs/HANDOFF-update-2.md`); dokumen ini
menurunkannya menjadi spesifikasi yang bisa dikerjakan. Turunan dari desain asli
`2026-11-27-earnapp-management-design.md`; yang tidak disebut di sini tidak berubah.

## 1. Latar belakang dan fakta EarnApp (mengikat)

- Dashboard EarnApp memperbarui earning tiap jam, sekitar menit ke-15; aman dibaca di menit 20–30.
- Hari baru di dashboard EarnApp (Indonesia) = 07.15 WIB; update 07.15 sudah masuk hari baru.
- `GET /dashboard/api/devices` per perangkat: `earned` (periode berjalan, **direset ke 0 saat WITHDRAW**) dan
  `earned_total` (lifetime perangkat, tidak pernah direset, hanya naik). Contoh terverifikasi (STBMANS-032): 27 Nov earned 0,259 /
  total 0,543; 1 Des earned 0,119 / total 0,953.
- Instal ulang EarnApp di STB menghasilkan `uuid` perangkat baru (`earnapp showid`).

Masalah kode saat ini: poller menyimpan hanya `earned`; "pendapatan hari ini" memakai 00.00 zona server; selisih earning
membuang penurunan (earning sekitar withdraw hilang); idle = menit sejak `earned` berubah > 90 (satu siklus terlewat sudah idle);
agen membaca `earnapp showid` hanya saat membuat koneksi; tidak ada fitur hapus STB.

## 2. Pendekatan

**A. Tetap memakai `earned` + heuristik deteksi reset — DITOLAK.** Menebak "penurunan = withdraw lalu tambahkan sisa" rapuh:
withdraw dan earning bisa jatuh dalam jam yang sama sehingga selisihnya tidak bisa dipisahkan, dan salah tebak berarti angka uang salah.

**B. Memakai `earned_total` sebagai dasar semua hitungan — DIPILIH.** Nilainya monoton naik dan tidak terpengaruh withdraw, sehingga
earning periode = selisih sederhana. Penurunan `earned` dengan `earned_total` tetap/naik dicatat hanya sebagai kejadian informasi
"Withdraw terdeteksi", tidak pernah mengubah angka pendapatan. Data lama tanpa `earned_total` memakai logika lama sebagai cadangan.

## 3. Model data (migrasi baru, nomor mengikuti `server/src/db/migrations/`)

- `008_earn_total.sql`
  - `ALTER TABLE earn_snapshots ADD COLUMN earned_total REAL`.
  - `earn_checkpoints(uuid TEXT, hour_ts INTEGER, ts INTEGER, earned REAL, earned_total REAL, PRIMARY KEY(uuid, hour_ts))`;
    `hour_ts` = awal jam (epoch ms, dibulatkan ke 3 600 000), `ts` = waktu polling sumbernya. Tabel sendiri (bukan dihitung
    on-the-fly) supaya hitungan harian/idle murah dan tahan retensi snapshot.
  - `earn_withdrawals(id INTEGER PK AUTOINCREMENT, uuid, ts, earned_before REAL, earned_after REAL, earned_total REAL)`.
  - Migrasi pengaturan: `idle_threshold_min` → `idle_cycles = clamp(ceil(menit/60), 1, 24)`, lalu hapus kunci lama.
- `009_uuid_history_maintenance.sql`
  - `station_uuid_history(station_id INTEGER REFERENCES stations(id), uuid TEXT, from_ts INTEGER, to_ts INTEGER)`; di-seed satu baris
    per stasiun yang sudah punya `earnapp_uuid` (`from_ts` = waktu migrasi).
  - `ALTER TABLE stations ADD COLUMN maintenance_until INTEGER` (NULL = tidak sedang perawatan).
- Retensi (`server/src/retention.ts`): checkpoint dan withdrawals dipangkas pada 35 hari.

## 4. Perilaku

### 4.1 Poller dan checkpoint (B)
Polling tetap tiap 5 menit (uptime/putus). Setiap snapshot kini menyimpan `earned_total`. Checkpoint jam ini ditulis dari polling sukses
**pertama** yang jatuh pada jendela menit `earn_window_start_min`–`earn_window_end_min` (default 20–30, menit dalam zona `tz`),
`INSERT OR IGNORE` per `(uuid, hour_ts)`. Withdraw: tiap polling dibandingkan dengan snapshot sebelumnya perangkat yang sama; jika
`earned` turun dan `earned_total` tidak turun → satu baris `earn_withdrawals`. UI menampilkan "update terakhir HH:MM" (checkpoint terbaru).

### 4.2 Batas hari (C)
Pengaturan `day_start` (default `07:15`) dan `tz` (default `Asia/Jakarta`, IANA, divalidasi `Intl`; tanpa dependensi baru).
`dayStartTs(now)` = batas terakhir ≤ now. Baseline = checkpoint terakhir dengan `ts` < batas; `earnedToday` = total terbaru − baseline.
Bila tidak ada baseline (perangkat baru), baseline = checkpoint paling awal perangkat itu. KPI "pendapatan hari ini", `earned24h`
per stasiun (24 jam bergulir, selisih total), ringkasan Telegram, dan peringkat IP (`attributeEarnings` dari selisih antar-checkpoint
berurutan) semuanya berbasis checkpoint. Snapshot lama tanpa `earned_total` memakai `deltas()` lama hanya untuk pasangan snapshot
yang keduanya tanpa `earned_total`.

### 4.3 Idle per siklus (D)
Setelan `idle_cycles` (default 3, 1–24) menggantikan `idle_threshold_min`. Stasiun `idle` bila N selisih checkpoint **berurutan jam**
terbaru semuanya tanpa kenaikan `earned_total`. Jam tanpa checkpoint memutus rangkaian (tidak dihitung "tidak naik"); kurang dari N+1
checkpoint berurutan → bukan idle; checkpoint terbaru lebih tua dari 2 jam → bukan idle (data basi). `disconnected`/`offline`
tetap lebih diprioritaskan. `deriveStatus` menerima `idle: boolean` sebagai ganti `earnedUnchangedMs/idleThresholdMs`.

### 4.4 Instal ulang EarnApp / uuid baru (E)
Agen menjalankan `earnapp showid` tiap 5 menit dan sesudah event restart EarnApp; bila hasil non-nil dan berbeda dari yang terakhir
dikirim, mengirim `{t:'uuid', earnapp_uuid}` (zod di server, format `sdk-node-…`). Server (satu fungsi `setStationUuid`, dipakai juga
oleh jalur hello): bila beda, tutup baris riwayat terbuka, buka baris baru, perbarui `stations.earnapp_uuid`, tulis audit
`station_uuid_changed` dan event. Earning stasiun = jumlah selisih semua uuid dalam riwayatnya. uuid lama yang tertinggal di dashboard
EarnApp menjadi "tidak terpetakan" tanpa alert (pemilik boleh menghapusnya di dashboard EarnApp). Peringkat IP memakai riwayat uuid.

### 4.5 Mode perawatan (F)
`stations.maintenance_until`. `POST /api/stations/:name/maintenance {minutes}` (default 60, 15–720) dan `DELETE` (akhiri). Selama aktif:
alert Telegram stasiun itu ditahan dan perbaikan **otomatis** dilewati (perbaikan manual tetap boleh); status tetap dihitung dan tampil
dengan badge "Perawatan". Saat perawatan berakhir/dihentikan dan stasiun masih `disconnected/offline`, alert dan perbaikan otomatis
berjalan seperti kejadian baru. Semua perubahan diaudit (`maintenance_start/end`). Detail STB punya tombol; dialog Hapus STB menawarkannya.

### 4.6 Hapus STB (G, permanen)
`DELETE /api/stations/:name` — sesi + CSRF + body `{confirm: "<nama>", uninstall_agent?: boolean}` (konfirmasi ketik nama; 400 bila beda).
Urutan: (1) bila `uninstall_agent` dan agen online, kirim preset baru `agent_uninstall` (Sistem, bahaya `high`, timeout 30 detik) lewat
dispatcher beraudit dan tunggu hasil (batas 15 detik; gagal/timeout tidak membatalkan penghapusan, hanya dilaporkan); (2) satu transaksi
menghapus baris stasiun dan data turunannya (`samples`, rollup, `events`, `outages`, `command_results`, `station_link`, `link_history`,
`ip_history`, `station_uuid_history`); `audit` dipertahankan; data earning berbasis uuid dibiarkan dan dipangkas retensi; (3) soket agen
ditutup dengan kode 4403 `removed`; agen yang menerima 4403 (atau 4401) memakai backoff 10 menit. Agen offline: cukup hapus di server
(token ikut hilang; agen yang muncul lagi ditolak). Agen `agent_uninstall`: kirim hasil dulu, jeda 3 detik, lalu `systemd-run`
detached yang menghentikan+menonaktifkan unit, menghapus biner, env, state, antrean, dan unit; **EarnApp tidak disentuh**. Tambahan:
`agent/uninstall.sh` (manual di STB) dan `install-fleet.sh --uninstall`.

### 4.7 Hardening dependensi (H)
Target: `npm audit` dan `npm audit --omit=dev` = 0 di `server` dan `web`. Server: `@fastify/static` → 11 (sesuaikan opsi, tetap
`wildcard:false`), `zod` → 4, `vitest` → 5. Web: `vite` → 8, `vitest` → 5 (+ `@vitejs/plugin-react`, jsdom/testing-library bila perlu).
Tanpa `npm audit fix --force` buta; paket tanpa perbaikan dicatat, bukan dipaksakan. Dikerjakan di repo, diuji, lalu pemilik `git pull` + build di VPS.

## 5. Pengaturan baru (UI Pengaturan + validasi zod)

| Kunci | Default | Batas |
|---|---|---|
| `idle_cycles` | 3 | integer 1–24 |
| `day_start` | `07:15` | `HH:MM` 24 jam |
| `tz` | `Asia/Jakarta` | IANA valid |
| `earn_window_start_min` / `earn_window_end_min` | 20 / 30 | 0–59, start < end |

`idle_threshold_min` dihapus dari skema (strict) dan dari UI; web dan server dirilis bersama.

## 6. "Call saya" (pertanyaan terbuka yang diputuskan)

1. Tabel baru: `earn_checkpoints`, `earn_withdrawals`, `station_uuid_history`; kolom `stations.maintenance_until`.
2. Withdraw tampil sebagai daftar info 7 hari di Ikhtisar (`overview.withdrawals`), bukan pendapatan negatif.
3. Ringkasan Telegram tetap dijadwalkan 08.00 waktu server (`SUMMARY_HOUR`; VPS sudah Asia/Jakarta) tetapi melaporkan **hari yang sudah selesai** (batas hari sebelumnya → batas hari terbaru, mis. kemarin 07:15 → hari ini 07:15 WIB), bukan "sejak batas hari": pada 08.00 hari baru baru berumur ~45 menit sehingga angkanya menyesatkan. Label: "Pendapatan kemarin (07:15–07:15)". Dihitung dengan `earnedBetween`: total checkpoint terakhir sebelum batas terbaru − total checkpoint terakhir sebelum batas sebelumnya.
4. Perangkat tanpa baseline sebelum batas hari memakai checkpoint paling awalnya (bisa mengecilkan hari pertama sebuah perangkat baru).
5. Jendela checkpoint dihitung di zona `tz` (menit-jam, aman untuk zona offset 30 menit).
6. Wording UI Indonesia: "Perawatan", "Withdraw terdeteksi", "Update terakhir HH:MM", "Siklus idle", "Hapus STB".
7. Retensi checkpoint 35 hari.

## 7. Pengujian
Tiap tugas berbasis TDD (vitest satu file per perintah; Go `go test` per paket). Tambahan: tes migrasi (DB lama → baru, kunci idle
dimigrasikan), tes e2e (`e2e.test.ts`, `e2e-go.test.ts`) tetap hijau, `PRAGMA foreign_key_check` bersih setelah hapus STB, tes drift
`presets.ts` ↔ `agent/internal/exec/presets.go`.

## 8. Di luar cakupan
Withdraw otomatis, notifikasi withdraw ke Telegram, penghapusan uuid lama di dashboard EarnApp, multi-pengguna.
