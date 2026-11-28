# EarnApp Management Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Web dashboard di VPS untuk memantau ±45 STB HG680-P (EarnApp), menampilkan peringatan ke Telegram, dan mengendalikan STB lewat perintah terminal.

**Architecture:** Agent Go di tiap STB mengirim sampel dan event lewat WebSocket (via Tailscale) ke server Node/TS dengan SQLite. Server juga mengambil data earning dari dashboard EarnApp lewat Docker Chrome (CDP) atau cookie manual, lalu menurunkan status, penyebab putus, statistik IP, peringatan, dan perbaikan. UI React menyajikan kisi + tabel. Jalur darurat: `tailscale ssh`.

**Tech Stack:** Node.js 22 + TypeScript, Fastify, `ws`, `better-sqlite3`, Playwright (CDP), `zod`, `otplib`, vitest; Go 1.22 (`gorilla/websocket`, `creack/pty`); React + Vite + xterm.js; Docker Compose; aaPanel nginx.

**Spec:** `docs/superpowers/specs/2026-11-27-earnapp-management-design.md`

## Global Constraints

- Sampel agent tiap 15 dtk; IP publik dicek tiap 60 dtk dengan 2 penyedia cadangan.
- Status `offline` = tidak ada sampel ≥ 60 dtk. `disconnected` = dashboard `uptime == 0` pada 2 polling berturut-turut ATAU `earnapp_active == false`. `idle` = `earned` tidak naik selama ambang default 90 menit (dapat diatur).
- Poller EarnApp tiap 5 menit. Dashboard API: `GET /dashboard/api/devices?appid=earnapp&version=1.694.28`, field `uuid,title,rate,earned,earned_total,country,ips,uptime(ms),total_uptime`.
- Antrean agent di disk maks 5 MB, buang yang tertua.
- Perbaikan: restart EarnApp → tunggu 5 menit → reboot → alert; maks 3 percobaan/24 jam/STB; jeda 10 menit. Ditahan bila penyebab link turun/DNS/internet mati serentak.
- Alert digabung: ≥ 5 STB bermasalah dalam 2 menit menjadi satu pesan.
- Perintah massal: concurrency 10, timeout 30 dtk, output maks 64 KB per STB, konfirmasi dengan mengetik jumlah STB bila > 1.
- Retensi: sampel mentah 7 hari, ringkasan per jam 1 tahun, event/riwayat/audit 1 tahun.
- Port CDP Chrome dan noVNC tidak pernah dipublikasikan; Chrome `mem_limit: 1g`; SQLite mode WAL.
- Semua perintah masuk log audit. Secret disimpan terenkripsi (kunci dari env `APP_SECRET`).
- Dashboard EarnApp hanya dibaca, tidak ada aksi pada akun.

## Review Focus

1. Dashboard memuat 56 perangkat, termasuk bukan-STB (mis. `AND-SM-A52S`): perangkat tanpa pemetaan tidak dihitung sebagai STB dan tidak memicu alert. (Task 8)
2. EarnApp di-install ulang sehingga `earnapp_uuid` berubah: pemetaan STB ↔ perangkat diperbarui saat `hello`, tanpa duplikat. (Task 6)
3. Cookie kedaluwarsa di tengah polling: status sesi menjadi `expired`, tidak crash, dan data lama tidak ditampilkan seolah baru. (Task 7)
4. Perintah massal ke 45 STB dengan satu STB menggantung atau mengeluarkan output sangat besar: yang lain tetap selesai, output dipotong 64 KB. (Task 12)
5. Penyedia IP publik gagal: `public_ip` bernilai null dan tidak dianggap pergantian IP atau IP kembar. (Task 2, 8)

---

## File Structure

```
agent/                 Go module "earnapp-agent"
  cmd/agent/main.go
  internal/collect/    parsers + collectors (cpu, temp, uptime, earnapp, ips)
  internal/events/     log line classifier
  internal/queue/      disk-backed ring queue
  internal/link/       WebSocket client, reconnect, hello
  internal/exec/       presets, shell, PTY sessions
  install.sh  earnapp-agent.service
server/                Node/TS
  src/protocol.ts  src/secrets.ts  src/status.ts
  src/db/{index.ts,migrations/001_init.sql}
  src/ingest/ws.ts
  src/earnapp/{session.ts,poller.ts}
  src/analytics/{ipStats.ts,cause.ts}
  src/alerts/{engine.ts,telegram.ts}
  src/repair/ladder.ts
  src/commands/{dispatcher.ts,terminal.ts,breakglass.ts,presets.ts}
  src/auth/{password.ts,totp.ts,session.ts}
  src/api/routes.ts  src/audit.ts  src/main.ts
  test/...
web/                   React + Vite
  src/{components,pages}/...
deploy/                docker-compose.yml, earnapp-mgmt.service, README.md
```

Repo belum berupa git; Task 1 menjalankan `git init` dan membuat `.gitignore` (`node_modules/`, `data/`, `.superpowers/`, `*.db`).

---

### Task 1: Scaffold server, protokol, skema SQLite

**Files:**
- Create: `server/package.json`, `server/tsconfig.json`, `server/vitest.config.ts`, `server/src/protocol.ts`, `server/src/db/index.ts`, `server/src/db/migrations/001_init.sql`, `.gitignore`
- Test: `server/test/protocol.test.ts`, `server/test/db.test.ts`

**Interfaces:**
- Produces (`protocol.ts`, zod schemas + inferred types): `Hello {t:'hello', station:string, token:string, earnapp_uuid:string|null, agent_version:string}`; `Sample {t:'sample', ts:number, cpu_pct:number, temp_c:number|null, uptime_s:number, local_ip:string, public_ip:string|null, earnapp_active:boolean, earnapp_since_s:number|null}`; `AgentEvent {t:'event', ts:number, kind:EventKind, detail:string}` dengan `EventKind = 'earnapp_restart'|'earnapp_stop'|'dns_fail'|'link_down'|'link_up'|'tailscale_down'|'tailscale_up'|'oom'|'reboot'|'temp_high'|'ip_change'`; `Cmd {t:'cmd', id:string, kind:'preset'|'shell', name?:string, script?:string, timeout_s:number}`; `CmdResult {t:'cmd_result', id:string, exit_code:number, stdout:string, stderr:string, timed_out:boolean}`; `PtyOpen {t:'pty_open', sid:string, cols:number, rows:number}`, `PtyData {t:'pty_data', sid:string, data:string /*base64*/}`, `PtyResize {t:'pty_resize', sid, cols, rows}`, `PtyClose {t:'pty_close', sid}`; `parseAgentMessage(raw:string): Hello|Sample|AgentEvent|CmdResult|PtyData|PtyClose`.
- Produces (`db/index.ts`): `openDb(path:string): Database` (better-sqlite3, WAL, migrasi diterapkan). Tabel: `stations(id, name UNIQUE, earnapp_uuid, token_hash, group_name, auto_repair)`, `samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s)`, `events(station_id, ts, kind, detail)`, `ip_history(station_id, ip, from_ts, to_ts)`, `earn_snapshots(uuid, ts, earned, uptime_ms, ips_json)`, `outages(station_id, from_ts, to_ts, cause, evidence_json)`, `commands(id, ts, target_count, kind, body)`, `command_results(command_id, station_id, exit_code, stdout, stderr, timed_out)`, `audit(ts, action, detail_json)`, `settings(key PRIMARY KEY, value)`.

- [ ] **Step 1: Tulis test gagal.** `protocol.test.ts`: `parseAgentMessage` menerima sampel valid (cpu_pct 12, temp_c 48) dan melempar untuk `{"t":"sample"}` tanpa `cpu_pct`; menolak `kind:"bogus"` pada event. `db.test.ts`: `openDb(':memory:')` membuat 10 tabel di atas (`SELECT name FROM sqlite_master`), `PRAGMA journal_mode` pada file sementara bernilai `wal`, dan memasukkan dua `stations` dengan `name` sama melempar error UNIQUE.
- [ ] **Step 2: Jalankan.** `cd server && npx vitest run` → FAIL (modul belum ada).
- [ ] **Step 3: Implementasi** `protocol.ts` dan `openDb` + `001_init.sql` sesuai Interfaces (migrasi dijalankan berurutan dari folder `migrations`, versi di `PRAGMA user_version`). Jalankan `git init` di root dan buat `.gitignore`.
- [ ] **Step 4: Jalankan** `npx vitest run` → PASS.
- [ ] **Step 5: Commit** `git add . && git commit -m "feat(server): scaffold, protocol schemas, sqlite schema"`

### Task 2: Agent — kolektor metrik (Go)

> Final review I7: `Sample.TS` = epoch **milidetik** saat sampel diambil (`time.Now().UnixMilli()`); `uptime_s` detik; `earnapp_since_s` = durasi unit aktif dalam detik (bukan timestamp). Test: `ts` sampel berada dalam ±1 dtk dari `time.Now().UnixMilli()`.

**Files:**
- Create: `agent/go.mod`, `agent/internal/collect/{cpu.go,temp.go,uptime.go,earnapp.go,ips.go,sample.go}`
- Test: `agent/internal/collect/collect_test.go`

**Interfaces:**
- Produces: `ParseProcStat(text string) (idle, total uint64, err error)`; `CPUPercent(prevIdle, prevTotal, idle, total uint64) float64`; `ParseThermal(text string) (celsius float64, err error)` (nilai milidegree dibagi 1000); `ParseUptime(text string) (seconds int64, err error)`; `EarnappState(runner func(args ...string) (string, error)) (active bool, sinceSeconds *int64)` (memanggil `systemctl show earnapp -p ActiveState -p ActiveEnterTimestampMonotonic`); `PublicIP(ctx, providers []string, get func(url string) (string, error)) (*string)` (nil bila semua gagal); `Collector.Sample(ctx) Sample`.

- [ ] **Step 1: Test gagal.** `TestParseProcStat` (baris `cpu  100 0 50 800 50 0 0 0` → idle 850, total 1000); `TestCPUPercent` (prev 850/1000, now 900/1200 → 75.0); `TestParseThermal` (`"48312\n"` → 48.312); `TestParseUptime` (`"3600.55 100.0"` → 3600); `TestPublicIPFallsBack` (provider pertama error, kedua `"1.2.3.4\n"` → `"1.2.3.4"`); `TestPublicIPAllFail` (semua error → nil, bukan string kosong).
- [ ] **Step 2:** `cd agent && go test ./internal/collect/` → FAIL.
- [ ] **Step 3: Implementasi** fungsi pada Interfaces; `Collector` membaca `/proc/stat`, `/sys/class/thermal/thermal_zone0/temp`, `/proc/uptime`, IP lokal dari antarmuka non-loopback pertama.
- [ ] **Step 4:** `go test ./internal/collect/` → PASS. Lalu `GOOS=linux GOARCH=arm64 go build ./...` → sukses.
- [ ] **Step 5: Commit** `git add agent && git commit -m "feat(agent): metric collectors"`

### Task 3: Agent — klasifikasi event dan antrean disk

**Files:**
- Create: `agent/internal/events/classify.go`, `agent/internal/events/watch.go`, `agent/internal/queue/queue.go`
- Test: `agent/internal/events/classify_test.go`, `agent/internal/queue/queue_test.go`

**Interfaces:**
- Catatan (final review I7): `Event.TS` = epoch milidetik saat kejadian; antrean menyimpan `ts` asli sehingga pengiriman ulang tetap membawa waktu kejadian.
- Produces: `ClassifyLogLine(unit string, line string) (kind string, ok bool)` (kind ∈ EventKind pada Task 1); `Watch(ctx, journal io.Reader, out chan<- Event)` (membaca `journalctl -f -o cat`, plus pemantau link dan Tailscale); `queue.Open(path string, maxBytes int64) (*Queue, error)`; `(*Queue).Push(msg []byte) error`; `(*Queue).Drain(send func(msg []byte) error) error` (hapus hanya yang berhasil dikirim, urut lama→baru); `(*Queue).Len() int`.

- [ ] **Step 1: Test gagal.** Classify: `"lookup api.earnapp.com: no such host"` → `dns_fail`; `"Out of memory: Killed process 812 (earnapp)"` → `oom`; `"earnapp.service: Stopped"` → `earnapp_stop`; baris acak → `ok=false`. Queue: push 3 pesan lalu Drain mengirim urutan a,b,c; Drain yang gagal pada pesan ke-2 menyisakan b dan c (`Len()==2`); `maxBytes=100` dengan 10 pesan 30-byte membuang yang tertua sehingga pesan pertama tidak ada.
- [ ] **Step 2:** `go test ./internal/events/ ./internal/queue/` → FAIL.
- [ ] **Step 3: Implementasi.** Queue: berkas append-only dengan header panjang per pesan, kompaksi saat melebihi `maxBytes`.
- [ ] **Step 4:** Jalankan lagi → PASS.
- [ ] **Step 5: Commit** `git commit -am "feat(agent): event classifier and disk queue"`

### Task 4: Agent — koneksi WebSocket dengan reconnect

**Files:**
- Create: `agent/internal/link/link.go`, `agent/cmd/agent/main.go`
- Test: `agent/internal/link/link_test.go`

**Interfaces:**
- Consumes: `queue.Queue` (Task 3), `collect.Collector` (Task 2), tipe pesan Task 1.
- Produces: `link.Config{URL, Token, Station string, SampleEvery time.Duration}`; `link.Run(ctx, cfg Config, col *collect.Collector, q *queue.Queue, handler func(msg []byte) []byte) error`: connect → kirim `hello` (berisi hasil `earnapp showid`) → kirim sampel tiap `SampleEvery` → saat tersambung kembali kuras antrean dahulu; saat putus, sampel dan event masuk antrean; backoff 1 dtk → 30 dtk maks.

- [ ] **Step 1: Test gagal** dengan `httptest` WebSocket server: (a) pesan pertama yang diterima adalah `hello` dengan `station` dan `token` yang benar; (b) server ditutup 2 interval, dibuka lagi → server menerima sampel yang tertahan berurutan menurut `ts` sebelum sampel baru; (c) `hello` berisi `earnapp_uuid:null` bila `showid` gagal, tidak menghentikan koneksi.
- [ ] **Step 2:** `go test ./internal/link/` → FAIL.
- [ ] **Step 3: Implementasi** `Run` dengan `gorilla/websocket`; `main.go` memuat konfigurasi dari `/etc/earnapp-agent.env` (`SERVER_URL`, `TOKEN`, `STATION`).
  - **Enroll flow (final review I1, wajib):** `TOKEN` di env adalah ENROLL token bersama. Bila `/etc/earnapp-agent/state` ada, pakai isinya di `hello`; bila tidak, pakai `TOKEN`. Saat server membalas `{"t":"enrolled","token":"..."}` (sekali, tepat setelah `hello` dengan enroll token), simpan token itu secara atomik (tulis berkas sementara mode 0600 di direktori mode 0700, `fsync`, `rename`) ke `/etc/earnapp-agent/state` (mode 600, direktori mode 700) dan pakai di semua `hello` berikutnya. Kode tutup `4401` (token salah) dan `4400` (hello tidak valid, mis. nama STB): jangan hot-loop — backoff panjang (≥ 5 menit) dan log jelas; `4000 'replaced'` (agent lain dengan nama sama): backoff juga. Pemasangan ulang memakai tombol "Izinkan enroll ulang" di UI (POST /api/stations/:name/reenroll) lalu `install.sh` menghapus token lama.
  - **Satuan waktu (final review I7):** setiap `ts` di `sample`/`event` adalah epoch **milidetik** (`time.Now().UnixMilli()`), diambil saat sampel/event terjadi (bukan saat dikirim ulang dari antrean); `uptime_s` dan `earnapp_since_s` dalam **detik** (`earnapp_since_s` = durasi unit aktif, bukan timestamp).
  - Test tambahan: (d) balasan `enrolled` disimpan ke berkas mode 0600 dan `hello` berikutnya memakai token itu; (e) close 4401 tidak menyambung ulang lebih cepat dari backoff panjang.
- [ ] **Step 4:** → PASS; `GOOS=linux GOARCH=arm64 go build ./cmd/agent` sukses.
- [ ] **Step 5: Commit** `git commit -am "feat(agent): websocket link with offline buffering"`

### Task 5: Agent — eksekusi perintah dan PTY

**Files:**
- Create: `agent/internal/exec/{presets.go,run.go,pty.go}`
- Test: `agent/internal/exec/exec_test.go`

**Interfaces:**
- Produces: `Presets map[string]string` dengan kunci `restart_earnapp`, `reboot`, `status`, `earnapp_log`, `update_agent`, `restart_tailscale`; `RunShell(ctx, script string, timeoutS int, maxOut int) CmdResult` (exit code, stdout/stderr dipotong `maxOut`, `TimedOut`); `RunPreset(ctx, name string, timeoutS int) (CmdResult, error)` (error untuk nama tak dikenal); `PTYManager.Open(sid string, cols, rows int, out func(data []byte)) error`, `.Write(sid string, data []byte)`, `.Resize(sid string, cols, rows int)`, `.Close(sid string)`.

- [ ] **Step 1: Test gagal.** `RunShell("echo hi; exit 3")` → stdout `"hi\n"`, exit 3; `RunShell("sleep 5", timeout 1)` → `TimedOut==true` dalam < 3 dtk; `RunShell("yes", timeout 1, maxOut 65536)` → `len(stdout) <= 65536`; `RunPreset("nope")` → error; PTY: Open `sh`, Write `"echo ok\n"`, output memuat `ok`; Close menghentikan proses.
- [ ] **Step 2:** `go test ./internal/exec/` → FAIL.
- [ ] **Step 3: Implementasi** dengan `os/exec` + grup proses (kill seluruh grup saat timeout) dan `creack/pty`. Hubungkan ke `link.Run` handler di `main.go`: `cmd` → `cmd_result`, `pty_*` → `PTYManager`.
- [ ] **Step 4:** → PASS (di Linux/WSL).
- [ ] **Step 5: Commit** `git commit -am "feat(agent): command execution and pty"`

### Task 6: Server — ingest WebSocket, registry STB, status

**Files:**
- Create: `server/src/ingest/ws.ts`, `server/src/status.ts`, `server/src/bus.ts`
- Test: `server/test/status.test.ts`, `server/test/ingest.test.ts`

**Interfaces:**
- Consumes: `openDb`, `parseAgentMessage` (Task 1).
- Produces: `type Status = 'earning'|'idle'|'disconnected'|'offline'`; `deriveStatus(i: {now:number, lastSampleTs:number|null, earnappActive:boolean, dashUptimeMs:number[] /*2 polling terakhir, terbaru dulu*/, earnedUnchangedMs:number, idleThresholdMs:number}): Status`; `attachIngest(server: http.Server, db: Database, bus: Bus): void` (jalur `/agent`); `Bus` = `EventEmitter` dengan event `sample`, `agent_event`, `cmd_result`, `pty_data`, `station_connected`, `station_disconnected`.

- [ ] **Step 1: Test gagal.** `status.test.ts`: `lastSampleTs = now-61000` → `offline`; `now-59000` + `earnappActive:false` → `disconnected`; sampel segar + `dashUptimeMs:[0,0]` → `disconnected`, `[0,5000]` → bukan `disconnected`; segar, aktif, `earnedUnchangedMs = 91*60000`, ambang 90 mnt → `idle`; ambang 90 mnt dan 89 mnt tak berubah → `earning`. `ingest.test.ts`: `hello` dengan token benar membuat/menemukan `stations` (nama) dan menyimpan `earnapp_uuid`; token salah → koneksi ditutup kode 4401 dan tidak ada baris tertulis; `hello` kedua dengan `earnapp_uuid` baru untuk STB yang sama memperbarui baris (tidak ada duplikat; Review Focus 2); `sample` tersimpan di `samples`, `event` di `events`.
- [ ] **Step 2:** `npx vitest run server/test/status.test.ts server/test/ingest.test.ts` → FAIL.
- [ ] **Step 3: Implementasi.** Token dibandingkan dengan `token_hash` (SHA-256, timing-safe); stasiun baru hanya dibuat bila ada token pendaftaran di `settings` (`enroll_token`). Urutan ditentukan waktu terima server; `ts` agent disimpan tapi di-clamp ke ±5 menit dari waktu server.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `git commit -am "feat(server): agent ingest and status derivation"`

### Task 7: Server — penyedia sesi EarnApp dan secret store

**Files:**
- Create: `server/src/secrets.ts`, `server/src/earnapp/session.ts`
- Test: `server/test/secrets.test.ts`, `server/test/session.test.ts`

**Interfaces:**
- Produces: `encrypt(plain:string, key:string): string`, `decrypt(blob:string, key:string): string` (AES-256-GCM); `type EarnappDevice = {uuid:string, title:string, rate:number, earned:number, earned_total:number, country:string, ips:string[], uptime:number, total_uptime:number}`; `interface SessionProvider { fetchDevices(): Promise<EarnappDevice[]>; health(): Promise<'valid'|'expired'|'error'> }`; `class ManualCookieProvider(getCookie: () => string|null, baseUrl?: string)`; `class ChromeCdpProvider(cdpUrl: string, pageFactory?)` (fetch dijalankan di dalam halaman dashboard lewat Playwright `connectOverCDP`).

- [ ] **Step 1: Test gagal.** secrets: round-trip `decrypt(encrypt("c","k"),"k")==="c"`; kunci salah melempar; dua `encrypt` identik menghasilkan blob berbeda. session (server HTTP tiruan): `ManualCookieProvider.fetchDevices()` mengirim header `Cookie` dan mengembalikan 2 perangkat dari JSON; respons 401/403 → `health()==='expired'` dan `fetchDevices()` melempar `SessionExpiredError` (Review Focus 3); respons 500 → `'error'`; tanpa cookie → `'expired'`. `ChromeCdpProvider` dengan `pageFactory` palsu: `evaluate` dipanggil dengan URL `/dashboard/api/devices?appid=earnapp&version=1.694.28`, halaman login (redirect) → `'expired'`.
- [ ] **Step 2:** `npx vitest run server/test/secrets.test.ts server/test/session.test.ts` → FAIL.
- [ ] **Step 3: Implementasi** sesuai Interfaces. `ChromeCdpProvider` tidak pernah mengembalikan cookie ke pemanggil.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `git commit -am "feat(server): earnapp session providers and secret store"`

### Task 8: Server — poller EarnApp, statistik IP, IP kembar

**Files:**
- Create: `server/src/earnapp/poller.ts`, `server/src/analytics/ipStats.ts`
- Test: `server/test/ipStats.test.ts`, `server/test/poller.test.ts`

**Interfaces:**
- Consumes: `SessionProvider` (Task 7), `openDb`, `Bus` (Task 6).
- Produces: `attributeEarnings(deltas: {uuid:string, from:number, to:number, delta:number}[], ipTimeline: Map<string, {ip:string, from:number, to:number|null}[]>): Map<string, number>` (key = IP; delta dialokasikan proporsional waktu per IP; STB tanpa IP diabaikan); `findSharedIps(current: {station:string, ip:string|null}[]): Map<string, string[]>` (hanya IP dengan ≥ 2 STB, `null` diabaikan); `class Poller(db, provider, bus, opts:{intervalMs:number})` dengan `pollOnce(): Promise<void>`, `start()`, `stop()`; `pollOnce` menyimpan `earn_snapshots` hanya untuk perangkat yang `earnapp_uuid`-nya terpetakan ke `stations`, dan memancarkan `bus.emit('poll', {...})`.

- [ ] **Step 1: Test gagal.** `attributeEarnings`: delta 0.10 selama 10:00–11:00 pada STB dengan IP A (10:00–10:30) lalu B (10:30–) → A 0.05, B 0.05; STB tanpa riwayat IP → peta kosong. `findSharedIps`: `[{s1,"1.1.1.1"},{s2,"1.1.1.1"},{s3,null},{s4,null}]` → `{"1.1.1.1":["s1","s2"]}` (dua `null` tidak dianggap kembar; Review Focus 5). Poller dengan penyedia palsu: 56 perangkat, hanya 45 terpetakan → 45 baris `earn_snapshots`, 11 sisanya dilaporkan sebagai `unmapped` dan tidak ada event/alert; `SessionExpiredError` → poller menyimpan status sesi `expired` di `settings` dan tidak melempar (Review Focus 1, 3).
- [ ] **Step 2:** `npx vitest run server/test/ipStats.test.ts server/test/poller.test.ts` → FAIL.
- [ ] **Step 3: Implementasi.** Setelah itu, pada data nyata, catat frekuensi perubahan `earned` ke `docs/superpowers/notes/earned-cadence.md` untuk menentukan ambang idle (spec bagian 9).
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `git commit -am "feat(server): earnapp poller and ip analytics"`

### Task 9: Server — diagnosa penyebab putus

**Files:**
- Create: `server/src/analytics/cause.ts`
- Test: `server/test/cause.test.ts`

**Interfaces:**
- Produces: `type Cause = 'reboot'|'link_down'|'dns_fail'|'tailscale_down'|'earnapp_stopped'|'oom'|'ip_changed'|'temp_high'|'unknown'`; `diagnose(events: {ts:number, kind:EventKind}[], uptimeResets: boolean, outageFrom:number): {cause:Cause, evidence:{ts:number, kind:EventKind}[]}` (jendela outageFrom−10 menit … outageFrom+1 menit; prioritas: reboot → link_down → dns_fail → tailscale_down → oom → earnapp_stopped → ip_changed → temp_high → unknown).

- [ ] **Step 1: Test gagal.** `uptimeResets:true` + event `dns_fail` → `reboot`; `[dns_fail, ip_change]` → `dns_fail`; `[oom, earnapp_stop]` → `oom`; event di luar jendela (−11 menit) diabaikan → `unknown`; daftar kosong → `unknown`, evidence `[]`.
- [ ] **Step 2:** `npx vitest run server/test/cause.test.ts` → FAIL.
- [ ] **Step 3: Implementasi** `diagnose` murni (tanpa I/O); hubungkan ke pembuatan baris `outages` di poller saat status berubah ke `disconnected`/`offline`.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `git commit -am "feat(server): outage cause diagnosis"`

### Task 10: Server — peringatan dan Telegram

**Files:**
- Create: `server/src/alerts/engine.ts`, `server/src/alerts/telegram.ts`
- Test: `server/test/alerts.test.ts`

**Interfaces:**
- Produces: `class TelegramClient(token:string, chatId:string, fetchImpl?)` dengan `send(text:string): Promise<void>` (hanya `chat_id` itu); `class AlertEngine(opts:{send:(text:string)=>Promise<void>, windowMs:number /*120000*/, groupMin:number /*5*/, now:()=>number})` dengan `report(station:string, status:Status|'ok', cause?:Cause): void`, `sessionExpired(): void`, `flush(): Promise<void>`, `dailySummary(data:{earnedToday:number, online:number, total:number}): Promise<void>`.

- [ ] **Step 1: Test gagal.** 1 STB `disconnected` (cause `dns_fail`) → satu pesan memuat nama STB dan `dns_fail` setelah `flush`; 6 STB bermasalah dalam 2 menit → tepat satu pesan "6 STB"; STB yang sama dilaporkan dua kali berturut-turut → hanya satu pesan; `report(s,'ok')` setelah masalah → pesan pulih; `sessionExpired()` → pesan "sesi EarnApp kedaluwarsa", tidak diulang dalam 6 jam; `TelegramClient.send` memanggil `https://api.telegram.org/bot<token>/sendMessage` dengan `chat_id` yang dikonfigurasi dan melempar pada status ≠ 200.
- [ ] **Step 2:** `npx vitest run server/test/alerts.test.ts` → FAIL.
- [ ] **Step 3: Implementasi.**
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `git commit -am "feat(server): alert engine and telegram client"`

### Task 11: Server — tangga perbaikan

**Files:**
- Create: `server/src/repair/ladder.ts`
- Test: `server/test/repair.test.ts`

**Interfaces:**
- Consumes: `Cause` (Task 9), `dispatch` (Task 12) lewat parameter `run: (station:string, preset:'restart_earnapp'|'reboot') => Promise<void>`.
- Produces: `class RepairController(opts:{run, now:()=>number, isAuto:(station:string)=>boolean, killSwitch:()=>boolean, massOutage:()=>boolean})` dengan `onDisconnected(station:string, cause:Cause): Promise<'started'|'held'|'skipped'|'exhausted'>`, `onRecovered(station:string): void`, `manualRepair(station:string): Promise<void>` (tangga sama, mengabaikan `isAuto`).

- [ ] **Step 1: Test gagal** (waktu palsu): auto aktif, cause `earnapp_stopped` → `run('restart_earnapp')` dipanggil, lalu setelah 5 menit belum pulih → `run('reboot')`; pulih sebelum 5 menit → reboot tidak dipanggil; cause `dns_fail` atau `massOutage()==true` → `'held'` dan `run` tidak dipanggil; `killSwitch()==true` → `'skipped'`; percobaan ke-4 dalam 24 jam → `'exhausted'`; dua `onDisconnected` dalam 10 menit → hanya yang pertama jalan; `isAuto==false` → `'skipped'` tetapi `manualRepair` tetap menjalankan tangga.
- [ ] **Step 2:** `npx vitest run server/test/repair.test.ts` → FAIL.
- [ ] **Step 3: Implementasi**; hitungan percobaan disimpan di `settings`/tabel `events` agar bertahan setelah restart server.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `git commit -am "feat(server): repair ladder"`

### Task 12: Server — dispatcher perintah, terminal, SSH darurat, audit

**Files:**
- Create: `server/src/commands/{dispatcher.ts,presets.ts,terminal.ts,breakglass.ts}`, `server/src/audit.ts`
- Test: `server/test/dispatcher.test.ts`, `server/test/terminal.test.ts`

**Interfaces:**
- Consumes: `Bus`, tipe `Cmd/CmdResult/Pty*` (Task 1, 6).
- Produces: `dispatch(targets:string[], spec:{kind:'preset'|'shell', name?:string, script?:string}, opts:{concurrency?:number /*10*/, timeoutS?:number /*30*/, confirm?:number}, deps:{send:(station:string, cmd:Cmd)=>Promise<CmdResult>, audit:(a:Audit)=>void}): AsyncIterable<{station:string, result:CmdResult|{error:string}}>` (melempar `ConfirmationError` bila `targets.length > 1` dan `opts.confirm !== targets.length`); `writeAudit(db, a:{action:string, detail:unknown}): void`; `class TerminalBridge(bus, send)` dengan `open(station, cols, rows): {sid:string, write(d:Buffer), resize(c,r), close()}`; `openBreakGlass(station:string, spawnImpl?): PtyStream` (menjalankan `tailscale ssh root@<station>` dalam PTY server).

- [ ] **Step 1: Test gagal.** (a) 45 target, `send` palsu dengan penghitung konkurensi → puncak konkurensi ≤ 10; (b) satu target tidak pernah menjawab, timeout 1 dtk → hasilnya `{error:'timeout'}` dan 44 lain selesai (Review Focus 4); (c) `stdout` 200 KB dari satu STB → dipotong 65536 byte; (d) 2 target tanpa `confirm` → `ConfirmationError`; `confirm:2` → lolos; 1 target tanpa `confirm` → lolos; (e) setiap `dispatch` menulis satu baris `audit` dengan jumlah target dan isi perintah; (f) `TerminalBridge.open` mengirim `pty_open`, `write` mengirim `pty_data` base64, data dari bus diteruskan, `close` mengirim `pty_close`; (g) `openBreakGlass('STBMANS-014')` memanggil spawn dengan argumen `['ssh','root@STBMANS-014']` pada biner `tailscale`.
- [ ] **Step 2:** `npx vitest run server/test/dispatcher.test.ts server/test/terminal.test.ts` → FAIL.
- [ ] **Step 3: Implementasi.** Daftar preset dibagikan ke UI lewat `presets.ts` (`PRESET_LABELS: Record<string,string>`).
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `git commit -am "feat(server): command dispatcher, terminal bridge, break-glass ssh, audit"`

### Task 13: Server — autentikasi

**Files:**
- Create: `server/src/auth/{password.ts,totp.ts,session.ts}`
- Test: `server/test/auth.test.ts`

**Interfaces:**
- Produces: `hashPassword(p:string): Promise<string>` / `verifyPassword(p:string, hash:string): Promise<boolean>` (scrypt); `verifyTotp(secret:string, code:string): boolean` (`otplib`, toleransi ±1 langkah); `class SessionStore(now)` dengan `create(): {id:string, csrf:string}`, `get(id:string): {csrf:string}|null` (kedaluwarsa 12 jam), `destroy(id)`; `class LoginLimiter(max:5, windowMs:900000)` dengan `attempt(ip:string): boolean`.

- [ ] **Step 1: Test gagal.** password benar/salah; hash dua kali berbeda; TOTP kode valid saat ini diterima, kode langkah −2 ditolak; sesi 12 jam + 1 detik → `null`; limiter: 5 percobaan lolos, ke-6 ditolak, lolos lagi setelah 15 menit.
- [ ] **Step 2:** `npx vitest run server/test/auth.test.ts` → FAIL.
- [ ] **Step 3: Implementasi.**
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `git commit -am "feat(server): auth (password, totp, sessions, rate limit)"`

### Task 14: Server — HTTP API, siaran langsung, retensi, main

**Files:**
- Create: `server/src/api/routes.ts`, `server/src/retention.ts`, `server/src/main.ts`
- Test: `server/test/api.test.ts`, `server/test/retention.test.ts`

**Interfaces:**
- Consumes: semua modul Task 1–13.
- Produces: `buildApp(deps): FastifyInstance` dengan rute (semuanya butuh sesi kecuali `POST /api/login`; metode mutasi butuh header CSRF): `POST /api/login {password,totp}`, `GET /api/overview` (KPI, daftar STB dengan status, `attention[]`, `ipRanking[]`, `sharedIps[]`), `GET /api/stations/:name` (sampel 24 jam, riwayat IP, `outages`), `POST /api/commands {targets,spec,timeoutS,confirm}` (stream NDJSON hasil), `POST /api/repair {targets}`, `GET/PUT /api/settings` (penyedia sesi, cookie manual, Telegram, ambang, auto-repair per STB/grup/global, kill switch), `GET /api/audit`, `GET /api/presets` (mengembalikan `PRESET_LABELS` dari Task 12), `GET /live` (WebSocket: `overview` dan `status_change`), `GET /terminal/:station` (WebSocket PTY), `GET /breakglass/:station` (WebSocket PTY); `rollupAndPrune(db, now:number): void`.

- [ ] **Step 1: Test gagal** (`fastify.inject`): `GET /api/overview` tanpa sesi → 401; `POST /api/login` salah → 401 dan setelah 5 kali → 429; sesi valid → `/api/overview` berisi 45 STB dan `unmapped` tidak ikut dalam `stations`; `POST /api/commands` 3 target tanpa `confirm` → 409; tanpa header CSRF → 403; `PUT /api/settings` dengan cookie manual → `GET` mengembalikan `cookie_set:true` dan tidak pernah isi cookie. Retensi: sampel 8 hari dihapus, sampel 6 hari tetap, ringkasan per jam dari sampel yang dihapus tersimpan (jumlah baris per jam sesuai).
- [ ] **Step 2:** `npx vitest run server/test/api.test.ts server/test/retention.test.ts` → FAIL.
- [ ] **Step 3: Implementasi** `buildApp`, `rollupAndPrune` (dijalankan tiap jam), dan `main.ts` yang merangkai: db, ingest, poller (5 menit), alert, repair, API, serta penyajian berkas statis `web/dist`.
- [ ] **Step 4:** → PASS. Jalankan `npx tsc --noEmit` → tanpa error.
- [ ] **Step 5: Commit** `git commit -am "feat(server): http api, live feed, retention, main wiring"`

### Task 15: Web — Ringkasan (kisi + tabel)

**Files:**
- Create: `web/package.json`, `web/vite.config.ts`, `web/src/api.ts`, `web/src/store.ts`, `web/src/components/{KpiRow,AttentionStrip,StationGrid,StationTable,SelectionBar,IpCards,ConfirmBulk}.tsx`, `web/src/pages/Overview.tsx`
- Test: `web/src/components/overview.test.tsx`

**Interfaces:**
- Consumes: `GET /api/overview`, `/live`, `POST /api/commands`, `POST /api/repair` (Task 14).
- Produces: `useSelection(): {selected:Set<string>, toggle(name), setMany(names), clear()}` (dipakai bersama kisi dan tabel); `ConfirmBulk({count, onConfirm})` hanya mengaktifkan tombol bila pengguna mengetik angka yang sama dengan `count`.

Tampilan mengikuti mockup `.superpowers/brainstorm/2026-1795782892/content/overview-combined-v2.html`.

- [ ] **Step 1: Test gagal** (vitest + testing-library): klik kotak kisi `STBMANS-020` menandai baris yang sama di tabel dan `SelectionBar` menampilkan "1 STB dipilih"; menyeret dari kotak 01 ke 05 memilih 5; `SelectionBar` tidak tampil saat tidak ada pilihan; `ConfirmBulk count=2` menonaktifkan tombol sampai input `"2"`; tabel mengurutkan baris `disconnected`/`offline` di atas `earning`; filter chip "Putus" hanya menampilkan baris `disconnected`; kotak dengan IP kembar memiliki penanda titik ungu (`data-dup="true"`).
- [ ] **Step 2:** `cd web && npx vitest run` → FAIL.
- [ ] **Step 3: Implementasi** komponen dan `Overview` dengan data dari `/api/overview` dan pembaruan `/live`.
- [ ] **Step 4:** → PASS; `npx vite build` sukses.
- [ ] **Step 5: Commit** `git add web && git commit -m "feat(web): overview with grid and table"`

### Task 16: Web — Detail STB, IP & Earning, Perintah/Terminal, Pengaturan, Login

**Files:**
- Create: `web/src/pages/{StationDetail,IpEarning,Commands,Settings,Login}.tsx`, `web/src/components/{TerminalView,Sparkline,PresetPicker}.tsx`
- Test: `web/src/pages/pages.test.tsx`

**Interfaces:**
- Consumes: Task 14 API; `PRESET_LABELS` melalui `GET /api/presets` (tambahkan rute ini di Task 14 bila belum ada).
- Produces: `TerminalView({url:string})` (xterm.js, WebSocket ke `/terminal/:station` atau `/breakglass/:station`).

- [ ] **Step 1: Test gagal.** Login: kolom password + kode TOTP, status 401 menampilkan pesan galat tanpa menghapus input; Commands: memilih 3 STB + preset mewajibkan `ConfirmBulk` dan hasil tampil per STB (sukses/galat/timeout berbeda warna); Terminal bebas untuk >1 STB berupa satu baris perintah, untuk 1 STB membuka `TerminalView`; Settings: pilihan penyedia sesi `chrome-cdp`/`manual-cookie` menampilkan kolom tempel cookie hanya untuk yang kedua, dan setelah disimpan kolom dikosongkan serta tampil "cookie tersimpan"; StationDetail memuat riwayat putus beserta penyebab dan tombol "SSH darurat".
- [ ] **Step 2:** `cd web && npx vitest run` → FAIL.
- [ ] **Step 3: Implementasi** halaman-halaman tersebut.
- [ ] **Step 4:** → PASS; `npx vite build` sukses.
- [ ] **Step 5: Commit** `git commit -am "feat(web): detail, ip, commands, settings, login pages"`

### Task 17: Deploy — Docker Chrome, systemd, aaPanel, installer agent

**Files:**
- Create: `deploy/docker-compose.yml`, `deploy/earnapp-mgmt.service`, `deploy/nginx-aapanel.conf`, `deploy/README.md`, `agent/install.sh`, `agent/earnapp-agent.service`
- Test: `deploy/check.sh`

**Interfaces:**
- Produces: `agent/install.sh --server <url> --token <t> --station <name>` (menyalin biner arm64, menulis `/etc/earnapp-agent.env`, mengaktifkan unit). `deploy/check.sh` menjalankan semua verifikasi di bawah.

- [ ] **Step 1: Tulis `deploy/check.sh`** yang gagal dulu: `docker compose -f deploy/docker-compose.yml config` sukses; hasil `config` memuat `mem_limit` 1g untuk layanan chrome, tidak memuat `ports:` yang memetakan port CDP (9222) ke host, dan jaringan bertipe `internal`; `shellcheck agent/install.sh` bersih; `bash agent/install.sh --help` keluar 0 dan menampilkan ketiga opsi; `nginx -t -c` untuk berkas konf contoh (bila nginx tersedia) memuat `proxy_set_header Upgrade` untuk `/agent`, `/live`, `/terminal`, `/breakglass`.
- [ ] **Step 2:** `bash deploy/check.sh` → FAIL (berkas belum ada).
- [ ] **Step 3: Tulis berkas.** Compose: layanan `chrome` (profil volume permanen, CDP hanya di jaringan internal, noVNC di-bind ke IP Tailscale VPS), layanan `server` dengan `APP_SECRET` dari env. README memuat: membuat swap 2 GB, bergabung VPS ke tailnet, login Google lewat exit node Tailscale rumah (tahap sekali), pasang Cloudflare Access (email pemilik), proxy aaPanel dengan dukungan WebSocket, cara menambah STB ke-N dengan `install.sh`.
- [ ] **Step 4:** `bash deploy/check.sh` → PASS.
- [ ] **Step 5: Commit** `git add deploy agent/install.sh agent/earnapp-agent.service && git commit -m "feat(deploy): compose, systemd, aaPanel, agent installer"`

### Task 18: Verifikasi ujung ke ujung dengan data nyata

**Files:**
- Create: `server/test/e2e.test.ts`, `docs/superpowers/notes/e2e-checklist.md`
- Test: `server/test/e2e.test.ts`

**Interfaces:**
- Consumes: semua modul.

- [ ] **Step 1: Test gagal (e2e di proses).** Jalankan server + dua agen simulasi (WebSocket) + penyedia EarnApp palsu: (a) kedua STB muncul di `/api/overview` dengan status `earning`; (b) agen 1 mengirim `dns_fail`, penyedia melaporkan `uptime:0` dua kali → status `disconnected`, `outages.cause == 'dns_fail'`, satu pesan Telegram palsu, dan **tidak** ada `restart_earnapp` (ditahan); (c) ganti penyebab menjadi `earnapp_stop` dengan auto-repair aktif → `restart_earnapp` terkirim ke agen 1; (d) kedua agen melaporkan `public_ip` sama → `sharedIps` memuat keduanya; (e) agen 2 diputus dan dihubungkan lagi dengan 3 sampel tertunda → ketiganya tersimpan berurutan.
- [ ] **Step 2:** `npx vitest run server/test/e2e.test.ts` → FAIL.
- [ ] **Step 3: Perbaiki** celah integrasi yang terungkap (tanpa menambah fitur). Tulis `e2e-checklist.md`: langkah uji manual di 1 STB nyata (pasang agent, matikan EarnApp, lihat alert dan perbaikan), uji cookie manual dengan cookie nyata, dan uji Chrome CDP.
- [ ] **Step 4:** `npx vitest run` (seluruh server) dan `cd ../agent && go test ./...` dan `cd ../web && npx vitest run` → semua PASS.
- [ ] **Step 5: Commit** `git add . && git commit -m "test: end-to-end flow and manual verification checklist"`

---

## Self-Review

- **Cakupan spec:** 6.1 → Task 2–5; 6.2 → Task 6; 6.3 → Task 7–8; 6.4 → Task 8; 6.5 → Task 9; 6.6 → Task 10; 6.7 → Task 11; 6.8 → Task 12, 16; 6.9 → Task 13, 14, 17; 6.10 → Task 15–16; 7 (retensi) → Task 14; jalur darurat → Task 12, 16; deploy/aaPanel/Chrome Docker → Task 17. Mode hemat RAM Chrome (6.3) sengaja tidak dibuat; spec menandainya bersyarat pada uji cookie, dicatat di checklist Task 18.
- **Konsistensi tipe:** `Status`, `Cause`, `EventKind`, `SessionProvider`, `Cmd/CmdResult`, `Bus` didefinisikan di Task 1, 6, 7, 9 dan dipakai dengan nama yang sama di Task 10–14. `PRESET_LABELS` dan `/api/presets` dijangkarkan di Task 12 dan 16.
- **Review Focus:** tiap baris punya tes pada task pemiliknya (Task 2/8, 6, 7, 8, 12).
- **Proporsi:** tugas berisi tanda tangan, nama tes, dan nilai spec; badan fungsi diserahkan ke pelaksana.
