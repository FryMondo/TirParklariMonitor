# TirParklariMonitor

[![CI](https://github.com/FryMondo/TirParklariMonitor/actions/workflows/ci.yml/badge.svg)](https://github.com/FryMondo/TirParklariMonitor/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Playwright](https://img.shields.io/badge/Playwright-E2E-2EAD33?logo=playwright&logoColor=white)](https://playwright.dev/)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](./docker-compose.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

A fault-tolerant **real-time slot availability monitor, multi-user Telegram bot, CLI toolkit, and local mock/fault-injection testbed** for the **Hamzabeyli** TIR parking (`tirparklari.com.tr`). Built with Node.js, strict TypeScript, built-in `node:sqlite` (WAL transactional outbox), `grammY`, Zod, Playwright, and Docker Compose (ARM64-ready).

## Architecture Overview

```mermaid
flowchart LR
  API["External API / mock_site<br/>(IS_REAL switch)"] -->|"GET availability (JSON / faults)"| RC["RequestCoordinator<br/>(FIFO, dedup, TTL, backoff)"]
  RC -->|"Zod + 3-state diffing"| SM["SharedMonitor<br/>(Europe/Istanbul)"]
  RC -.->|"snapshots & lock"| RS[("request-state.db<br/>(SQLite WAL)")]
  SM -->|"transactional outbox"| DB[("monitor.db<br/>(SQLite WAL)")]
  DB -->|"429 / 403 / UNCERTAIN"| NF["Notifications Queue"]
  NF --> TG["grammY Telegram Bot<br/>(private chats)"]
```

## Screenshots

| Check Availability | Live Slot Notifications | Mock `/admin` Panel (Faults & Slots) |
| :---: | :---: | :---: |
| ![Check availability](./tg_bot/screenshots/02-check-availability.jpg) | ![Slot notifications](./tg_bot/screenshots/05-notifications.jpg) | ![Admin panel slots tab](./mock_site/screenshots/04-admin-tab-slots.jpg) |

## Scope, Ethics & Real vs. Mock

- **Real-world production monitoring (`IS_REAL=true`):** Read-only `GET` availability monitoring was deployed on **Oracle Cloud** and used by real drivers to track open days and time windows. Requests pass through a single serialized `RequestCoordinator` with in-flight deduplication, TTL caching, `RESPECT_RETRY_AFTER=true` by default, and bounded exponential backoff (up to `5 m` with ±15% jitter) on `429`/`5xx`/HTML/network errors.
- **Booking assistant (`booking:live`):** Strictly **mock-tested** and **human-in-the-loop** — requires a real user click (`e.isTrusted`) on border-gate confirmation, never bypasses Cloudflare Turnstile or WhatsApp OTP, and performs **no production auto-booking**.
- **Disclaimer:** Independent, unofficial engineering project not affiliated with `tirparklari.com.tr` or TOBB/GTI.

### Sandbox Demo Mode (Oracle Cloud ARM64 / Docker Compose)

Run a public portfolio Telegram bot safely with **zero requests to the live site** and no exposed admin endpoint:

```env
IS_REAL=false
MOCK_BIND=127.0.0.1
MOCK_ADMIN_DISABLED=true
MOCK_DEMO_LOOP_SECONDS=45
TELEGRAM_BOT_TOKEN=<your_sandbox_bot_token>
```

- **Live Sandbox Bot:** `@your_demo_bot` *(placeholder — deploy link coming soon)*
- **Demo Video:** *[60–90 s walkthrough placeholder — Loom / YouTube]*

## Module Documentation

| Module | Documentation | Purpose |
|---|---|---|
| **Telegram Bot** | [`tg_bot/README.md`](./tg_bot/README.md) | Bot token setup, tracking workflows, notification queue, SQLite schema, and UI screenshots |
| **CLI Utilities** | [`cli/README.md`](./cli/README.md) | All terminal commands (`once`, `start`, `watch:period`, `booking:live`, `booking`, `metrics`, `monitoring:resume`) with output and log examples |
| **Mock Site** | [`mock_site/README.md`](./mock_site/README.md) | Local Hamzabeyli clone, 6 `/admin` tabs, real-data Proxy, slot flash, fault injection, 5 Turnstile modes, and UI screenshots |

---

## Project Architecture

```text
TirParklariMonitor/
├── src/                      # Shared monitoring core, configuration, logging, and metrics
│   ├── config.ts             # Unified configuration (.env, IS_REAL, getTargetBaseUrl())
│   ├── core.ts               # Europe/Istanbul dates, 4-day window, state comparison
│   ├── http.ts               # Availability API HTTP client, error classification, ECONNREFUSED hint
│   ├── logger.ts             # Unified logger with daily rotation (+03:00), secret redaction, and err.cause
│   ├── metrics.ts            # Timing and counter writer to logs/metrics.jsonl (NDJSON)
│   ├── model.ts              # Zod response schema and slot classification (AVAILABLE / OCCUPIED / UNKNOWN)
│   ├── poll-config.ts        # Polling intervals, timeouts, and request delay settings
│   ├── request-coordinator.ts# Shared request queue, cache, dedup, Retry-After & exponential backoff
│   ├── request-state.ts      # SQLite WAL request state (request-state.db) and collector lock (collector-lock.db)
│   ├── storage.ts            # Persistence for data/state.json and data/available_slots.txt
│   ├── view.ts               # Snapshot, period, and console output formatting
│   └── booking/              # Playwright helpers for booking:live and booking
├── tg_bot/                   # Telegram bot (grammY + SQLite)
├── cli/                      # Terminal command entry points
├── mock_site/                # Local Hamzabeyli Mock server + /admin panel
│   └── public/               # Static HTML/CSS/JS interfaces (/randevu/al and /admin)
├── tests/                    # Vitest test suite (unit, integration, and Live Mock E2E)
├── .github/workflows/ci.yml  # GitHub Actions CI (typecheck, tests, Docker Compose config, docker build)
├── Dockerfile                # Multi-arch (AMD64/ARM64) Node 22 slim non-root image (USER node)
├── docker-compose.yml        # Orchestration for mock-site, tg-bot, and profile-based cli
├── booking-live.cmd          # Quick Windows launcher for booking:live with UTF-8 (chcp 65001)
├── .env.example              # Unified environment configuration template
├── data/                     # Runtime SQLite DBs, state.json, slot history (in .gitignore)
└── logs/                     # monitor.log, users.log, metrics.jsonl (in .gitignore)
```

> **UI vs. Log Languages:** The Telegram bot UI and the Mock site / `/admin` web UI are in Ukrainian (matching the target booking flow). All CLI commands, terminal I/O, and log files (`logs/monitor.log`, `logs/users.log`) are in English with ASCII units (`ms`, `s`, `m`) to ensure clean output in Windows PowerShell and CMD without encoding issues.

---

## Quick Start (Local)

### Requirements

- **Node.js:** `^22.15.0 || ^24.0.0 || >=26.0.0` (Node.js 22 LTS recommended) and `npm`.
- **Playwright Chromium** (required only for `booking:live` and `booking`): `npx playwright install chromium`.

### Installation

In **CMD**:

```cmd
npm ci
copy .env.example .env
```

In **PowerShell**:

```powershell
npm ci
Copy-Item .env.example .env
```

Edit `.env` in UTF-8 (for example, set `IS_REAL=false` to work against the local Mock site or `IS_REAL=true` for the live `tirparklari.com.tr` site, and set `TELEGRAM_BOT_TOKEN` for the bot).

### Available Scripts (`package.json`)

| Command | Purpose | Details |
|---|---|---|
| `npm run once` | Single check of all dates in the 4-day window | [`cli/README.md`](./cli/README.md#npm-run-once) |
| `npm start` | Continuous console monitoring of all dates | [`cli/README.md`](./cli/README.md#npm-start) |
| `npm run watch:period` | Interactive monitoring for a selected date and time range | [`cli/README.md`](./cli/README.md#npm-run-watchperiod) |
| `npm run bot` | Start the Telegram bot and shared background monitor | [`tg_bot/README.md`](./tg_bot/README.md) |
| `npm run mock:site` | Start the local Hamzabeyli Mock site and `/admin` | [`mock_site/README.md`](./mock_site/README.md) |
| `npm run booking:live` | Live slot search and booking assistant in Chromium (also `booking-live.cmd`) | [`cli/README.md`](./cli/README.md#npm-run-bookinglive--booking-livecmd) |
| `npm run booking` | Legacy safe form-preparation mode (blocks POST/OTP) | [`cli/README.md`](./cli/README.md#npm-run-booking) |
| `npm run metrics` | Aggregate timing and counter report from `logs/metrics.jsonl` | [`cli/README.md`](./cli/README.md#npm-run-metrics) |
| `npm run monitoring:resume` | Clear a saved monitoring pause in `data/request-state.db` | [`cli/README.md`](./cli/README.md#npm-run-monitoringresume) |
| `npm run build` | TypeScript typecheck (`tsc --noEmit`) | — |
| `npm test` | Run all Vitest tests | — |

---

## Running with Docker (`docker-compose.yml`)

`docker-compose.yml` defines three services:

| Service | Run Mode | Notes |
|---|---|---|
| **`mock-site`** | Persistent (`docker compose up -d`) | Publishes `${MOCK_BIND:-127.0.0.1}:${MOCK_PORT:-8787}:${MOCK_PORT:-8787}` (loopback-only by default for VPS safety), binds `MOCK_HOST=0.0.0.0` inside the container, supports `MOCK_ADMIN_DISABLED` and `MOCK_DEMO_LOOP_SECONDS`, and includes a healthcheck on `GET /api/v1/mock/runtime`. |
| **`tg-bot`** | Persistent (`docker compose up -d`) | Waits for `mock-site` (`condition: service_healthy`). Inside the Docker network, `MOCK_BASE_URL` is overridden to `http://mock-site:${MOCK_PORT:-8787}`. When `IS_REAL=true`, it connects directly to `REAL_BASE_URL`. |
| **`cli`** | On-demand (`profiles: ["cli"]`) | Invoked via `docker compose run --rm cli ...` for non-GUI commands (`once`, `start`, `watch:period`, `metrics`). |

All three services mount shared volumes `./data:/app/data` and `./logs:/app/logs`, run as non-root `USER node` (UID `1000`, compatible with Ubuntu ARM64 hosts like Oracle Cloud `VM.Standard.A1.Flex`), and load `.env` (optional).

> **Note on `collector-lock.db`:** When `IS_REAL=true`, running two collectors concurrently in the same `data/` directory is blocked by `data/collector-lock.db`. When `IS_REAL=false` (local Mock site), concurrent access is allowed so `tg-bot` and one-off CLI commands do not conflict. `npm run metrics` only reads `logs/metrics.jsonl` and never acquires `collector-lock.db`.

> **Why `booking:live` runs locally on Windows:** It opens a visible Chromium window (`headless: false`) for form verification, Turnstile interaction, OTP entry, and the local terminal bell (`\x07`). `Dockerfile` sets `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` to keep the container image lean. Local `npm run booking:live` (or `booking-live.cmd`) on Windows connects directly to `http://localhost:8787` served by the `mock-site` container.

Common Docker Compose commands:

```sh
# Start mock-site and tg-bot in the background
docker compose up -d

# Follow logs for the bot or mock site
docker compose logs -f tg-bot
docker compose logs -f mock-site

# Run one-off CLI commands or view metrics via the cli profile
docker compose run --rm cli npm run once
docker compose run --rm cli npm run metrics -- --last

# Stop containers
docker compose down
```

---

## Configuration (`.env` and `IS_REAL`)

All modules (`src/`, `tg_bot/`, `cli/`, `mock_site/`) load settings through `src/config.ts` from the root `.env` file.

The primary switch is **`IS_REAL`**:
- **`IS_REAL=true`** — `getTargetBaseUrl()` resolves to `REAL_BASE_URL` (default `https://tirparklari.com.tr`).
- **`IS_REAL=false`** — `getTargetBaseUrl()` resolves to `MOCK_BASE_URL` (default `http://localhost:8787`; if `MOCK_BASE_URL` is omitted, it is built from `http://${MOCK_HOST}:${MOCK_PORT}`).

| Variable | Default | Range / Notes | Description |
|---|---|---|---|
| `IS_REAL` | `true` | `true` / `false` (`1` / `0`) | Switches between the live site and the local `mock_site` |
| `REAL_BASE_URL` | `https://tirparklari.com.tr` | URL (`http` or `https`) | Base URL of the live TirParklari site |
| `MOCK_BASE_URL` | `http://localhost:8787` | URL (`http` or `https`) | Base URL of the Mock site when `IS_REAL=false` |
| `MOCK_HOST` | `localhost` | non-empty string | Host bound by `mock_site/server.ts` (overridden to `0.0.0.0` in Docker) |
| `MOCK_PORT` | `8787` | `1..65535` | Port of the Mock site |
| `MOCK_BIND` | `127.0.0.1` | IP address | Host interface for Docker port publishing (`127.0.0.1` keeps port 8787 private on VPS) |
| `PARK` | `hamzabeyli` | `hamzabeyli` | Supported TIR parking location |
| `POLL_INTERVAL_SECONDS` | `60` | `1..86400` | Polling interval for general monitoring |
| `PERIOD_POLL_INTERVAL_SECONDS` | `10` | `1..86400` | Polling interval for period trackings (`watch:period` and Telegram) |
| `REQUEST_TIMEOUT_SECONDS` | `10` | `1..300` | HTTP request timeout (also used by `mock_site` Proxy) |
| `REQUEST_DELAY_MS` | `1000` (real) / `0` (mock) | `0..60000` | Minimum spacing between sequential HTTP GET requests in `RequestCoordinator` |
| `FALLBACK_DAYS` | `4` | `1..366` | Number of days in the window starting from the current date in `Europe/Istanbul` |
| `RESPECT_RETRY_AFTER` | `true` (real) / `false` (mock) | `true` / `false` (`1` / `0`) | Honor server `Retry-After` header on HTTP 429 (explicit env value always wins) |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` | Minimum severity written to log files |
| `LOG_RETENTION_DAYS` | `30` | `1..3650` | Retention period in days for rotated logs and metrics |
| `VERBOSE` | `false` | `true` / `false` (`1` / `0`) | Echoes logs to console in `cli`; enables extra diagnostics |
| `LOCAL_SOUND` | `false` | `true` / `false` (`1` / `0`) | Emits terminal bell (`\x07`) when spots appear or increase |
| `TELEGRAM_ENABLED` | `true` | `true` / `false` (`1` / `0`) | Enables `npm run bot` |
| `TELEGRAM_BOT_TOKEN` | *(empty)* | Token from `@BotFather` | Required only for `npm run bot` (automatically redacted in logs) |
| `DATABASE_PATH` | `./data/monitor.db` | non-empty path | Path to the Telegram bot SQLite database |
| `DEFAULT_URGENT_NOTIFICATIONS` | `false` | `true` / `false` (`1` / `0`) | Initial urgent notification setting for new period trackings |
| `TURNSTILE_SITE_KEY` | *(empty)* | Cloudflare Site Key | Custom Site Key for `custom` Turnstile mode in `mock_site` |
| `TURNSTILE_SECRET_KEY` | *(empty)* | Cloudflare Secret Key | Custom Secret Key for `custom` Turnstile mode (automatically redacted in logs) |
| `MOCK_DEFAULT_HOLD_SECONDS` | `360` | `1..86400` | Default slot hold duration (OTP timer) in `mock_site` |
| `MOCK_DEFAULT_OTP` | `123456` | `4..8` digits | Fixed OTP code in `mock_site` |
| `MOCK_ADMIN_DISABLED` | `false` | `true` / `false` (`1` / `0`) | Disables `/admin` and `/admin/api/*` (`404`) and blocks `proxy` mode |
| `MOCK_DEMO_LOOP_SECONDS` | `0` | `0..86400` | Cyclically opens/closes future demo slots every N seconds (`0` = disabled) |

---

## Monitoring Rules, Timings, and TLS

- **4-day window:** The site displays today in Turkey (`Europe/Istanbul`) plus the next 3 days (`FALLBACK_DAYS=4`). Slots whose start time has already passed in Turkey time are excluded.
- **Slot classification (`src/model.ts`):**
  - `AVAILABLE`: `kalan > 0 && acik === true && kapali === false`
  - `OCCUPIED`: `kalan === 0 && acik === false && kapali === false`
  - `UNKNOWN`: any other combination, contradictory daily totals (`gunAlinabilir`, `gunKalan`, `gunKapasite`), or missing 30-minute slots. Unknown states or API errors are never treated as spots disappearing.
- **Timings and retries (`src/request-coordinator.ts`):**
  - The first request on startup executes **immediately** — stale saved pauses do not block startup, and a leftover `in_flight` flag in `request-state.db` is automatically cleared with a `[WARN]` log entry.
  - In **real mode (`IS_REAL=true`)**, consecutive `429`, `5xx`, `html`, `network`, or `timeout` errors trigger **bounded exponential backoff** starting from the polling interval, capped at **5 minutes (`300_000 ms`)** with ±15% jitter. When `RESPECT_RETRY_AFTER=true` and `Retry-After` is longer than the backoff delay, `max(backoffMs, retryAfterMs)` is used. The first valid response resets the backoff counter to `0`.
  - In **mock mode (`IS_REAL=false`)**, retries stay at the fixed polling interval for fast deterministic testing (unless `RESPECT_RETRY_AFTER=true` is explicitly set).
- **TLS and system certificates:** All network-enabled npm scripts (`start`, `once`, `watch:period`, `bot`, `booking`, `booking:live`, `mock:site`) run with Node.js `--use-system-ca` so system trusted certificates are used (including for `mock_site` Proxy on Windows). `NODE_EXTRA_CA_CERTS` is also supported. On `fetch()` errors, the logger unwraps the full `err.cause` chain (`code` + `message`).

---

## Logs and Metrics

> Because `logs/` is listed in `.gitignore`, its files are not committed to Git. The format and real examples are documented below.

### Log Files (`logs/monitor.log` and `logs/users.log`)

- **Line format:** `[YYYY-MM-DD HH:mm:ss +03:00] [LEVEL] [component] message`
- **Components (`LogComponent`):** `app`, `http`, `monitor`, `tg_bot`, `live`, `browser`, `turnstile`, `mock`.
- **Rotation and cleanup:** On a new date in `Europe/Istanbul`, the active log file is rotated to `monitor.YYYY-MM-DD.log` or `users.YYYY-MM-DD.log` and automatically deleted after `LOG_RETENTION_DAYS` days.
- **Secret redaction:** `TELEGRAM_BOT_TOKEN` and `TURNSTILE_SECRET_KEY` are automatically masked as `[REDACTED]` / `[REDACTED_TOKEN]`.
- **`mock:site` console behavior:** Only `WARN` and `ERROR` lines are printed to the terminal, while `logs/monitor.log` records all events matching `LOG_LEVEL`.
- **`IS_REAL=false` hint:** When the local Mock site is not running, `src/http.ts` appends `Start it with "npm run mock:site" or "docker compose up -d"`.

**Sample `logs/monitor.log` entries:**

```text
[2026-12-18 11:02:10 +03:00] [INFO] [app] Monitor started (mode: mock, interval: 1 m, delay: 0 ms, target: http://localhost:8787).
[2026-12-18 11:02:10 +03:00] [INFO] [http] 2026-12-18: checked in 24 ms - available slots: 2 (5 spots).
[2026-12-18 11:02:10 +03:00] [INFO] [monitor] 2026-12-18 14:00-14:30: spots appeared (0 -> 2).
[2026-12-18 11:02:10 +03:00] [INFO] [monitor] Summary: checked 4/4; ok=4, errors=0; open_slots=2, open_spots=5, new_events=1.
[2026-12-18 11:03:05 +03:00] [WARN] [http] 2026-12-18: Network error (code ECONNREFUSED) - local mock_site at http://localhost:8787 is not running. Start it with "npm run mock:site" or "docker compose up -d" (12 ms) - next attempt in 10 s.
[2026-12-18 11:04:12 +03:00] [INFO] [live] PREPARING_FORM 2026-12-18 14:00-14:30 | slot found (2 spots), opening booking form.
[2026-12-18 11:04:15 +03:00] [INFO] [browser] Form filled and verified in 2.6 s (browser: 364 ms, page: 524 ms).
[2026-12-18 11:04:15 +03:00] [INFO] [turnstile] Turnstile check passed in 698 ms.
[2026-12-18 11:04:15 +03:00] [INFO] [live] AWAITING_CONFIRMATION | verify form, rules, and border gate. Confirm submission in browser.
[2026-12-18 11:04:22 +03:00] [INFO] [mock] POST Baslat hold created: otpId=otp_91a2c3, hold=360s
[2026-12-18 11:04:31 +03:00] [INFO] [live] BOOKED 2026-12-18 14:00-14:30 | Booking number: HB-20261218-0001 (total: 19.4 s)
```

**Sample `logs/users.log` entries:**

```text
[2026-12-18 11:05:01 +03:00] [INFO] [tg_bot] user=1 action=registered
[2026-12-18 11:05:02 +03:00] [INFO] [tg_bot] user=1 action=start
[2026-12-18 11:05:08 +03:00] [INFO] [tg_bot] user=1 action=check
[2026-12-18 11:05:19 +03:00] [INFO] [tg_bot] user=1 tracking=21 action=tracking_created type=PERIOD
[2026-12-18 11:05:20 +03:00] [INFO] [tg_bot] user=1 tracking=21 action=notification_attempt kind=INITIAL
[2026-12-18 11:05:20 +03:00] [INFO] [tg_bot] user=1 tracking=21 action=notification_sent kind=INITIAL
[2026-12-18 11:06:10 +03:00] [INFO] [tg_bot] user=1 tracking=21 action=tracking_deleted
```

### Metrics (`logs/metrics.jsonl` and `npm run metrics`)

All timings (in milliseconds) and counters are recorded as NDJSON lines in `logs/metrics.jsonl`. Each record contains `ts` (ISO `+03:00`), `session` (e.g., `s_533c`), `mode` (`mock` | `real`), `type` (`timing` | `counter`), `name`, `value`, and optional `tags`.

- **Timings (`timing`):** `poll_interval_actual_ms`, `poll_drift_ms`, `scheduler_wait_ms`, `request_queue_wait_ms`, `availability_request_ms`, `response_validation_ms`, `candidate_selection_ms`, `event_processing_ms`, `telegram_queue_wait_ms`, `telegram_send_ms`, `detection_to_telegram_sent_ms`, `browser_startup_ms`, `context_creation_ms`, `page_navigation_ms`, `date_selection_ms`, `slot_selection_ms`, `form_fill_ms`, `form_validation_ms`, `detection_to_form_ready_ms`, `turnstile_ready_ms`, `baslat_request_ms`, `otp_verify_ms`, `booking_attempt_total_ms`, `local_notification_ms`.
- **Counters (`counter`):** `http_requests_total`, `slots_detected_total`, `booking_attempts_total`, `turnstile_events_total`, `telegram_deliveries_total`.

**Sample `logs/metrics.jsonl` lines:**

```json
{"ts":"2026-12-18T00:49:56.183+03:00","session":"s_533c","mode":"mock","type":"timing","name":"scheduler_wait_ms","value":0.074}
{"ts":"2026-12-18T00:49:56.265+03:00","session":"s_533c","mode":"mock","type":"timing","name":"availability_request_ms","value":52.898,"tags":{"date":"2026-12-20","status":200}}
{"ts":"2026-12-18T00:49:56.266+03:00","session":"s_533c","mode":"mock","type":"counter","name":"http_requests_total","value":1,"tags":{"status":200,"kind":"ok"}}
{"ts":"2026-12-18T00:49:56.287+03:00","session":"s_533c","mode":"mock","type":"counter","name":"slots_detected_total","value":1,"tags":{"date":"2026-12-20","event":"new"}}
{"ts":"2026-12-18T00:49:58.889+03:00","session":"s_533c","mode":"mock","type":"timing","name":"detection_to_form_ready_ms","value":2601.635,"tags":{"date":"2026-12-20"}}
{"ts":"2026-12-18T00:50:07.983+03:00","session":"s_533c","mode":"mock","type":"counter","name":"turnstile_events_total","value":1,"tags":{"stage":"baslat","result":"client_error"}}
{"ts":"2026-12-18T00:50:08.322+03:00","session":"s_533c","mode":"mock","type":"timing","name":"booking_attempt_total_ms","value":12034.9,"tags":{"outcome":"challenge_failed","date":"2026-12-20"}}
{"ts":"2026-12-18T00:50:08.323+03:00","session":"s_533c","mode":"mock","type":"counter","name":"booking_attempts_total","value":1,"tags":{"outcome":"challenge_failed"}}
```

**Sample `npm run metrics -- --last` output:**

```text
> tirparklarimonitor@1.0.0 metrics
> node --import tsx cli/metrics-report.ts --last

File: logs/metrics.jsonl | Sessions: s_533c | Mode: mock | Period: 2026-12-18T00:49:56.183+03:00 .. 2026-12-18T00:50:08.323+03:00

Timings (ms):
┌─────────┬──────────────────────────────┬───────┬─────────┬─────────┬─────────┬─────────┬─────────┬─────────┐
│ (index) │ name                         │ count │ min     │ mean    │ p50     │ p95     │ p99     │ max     │
├─────────┼──────────────────────────────┼───────┼─────────┼─────────┼─────────┼─────────┼─────────┼─────────┤
│ 0       │ 'scheduler_wait_ms'          │ 1     │ 0.07    │ 0.07    │ 0.07    │ 0.07    │ 0.07    │ 0.07    │
│ 1       │ 'request_queue_wait_ms'      │ 1     │ 16.65   │ 16.65   │ 16.65   │ 16.65   │ 16.65   │ 16.65   │
│ 2       │ 'availability_request_ms'    │ 1     │ 52.9    │ 52.9    │ 52.9    │ 52.9    │ 52.9    │ 52.9    │
│ 3       │ 'response_validation_ms'     │ 1     │ 0.88    │ 0.88    │ 0.88    │ 0.88    │ 0.88    │ 0.88    │
│ 4       │ 'candidate_selection_ms'     │ 1     │ 1.39    │ 1.39    │ 1.39    │ 1.39    │ 1.39    │ 1.39    │
│ 5       │ 'browser_startup_ms'         │ 1     │ 363.62  │ 363.62  │ 363.62  │ 363.62  │ 363.62  │ 363.62  │
│ 6       │ 'context_creation_ms'        │ 1     │ 30.98   │ 30.98   │ 30.98   │ 30.98   │ 30.98   │ 30.98   │
│ 7       │ 'page_navigation_ms'         │ 1     │ 524.09  │ 524.09  │ 524.09  │ 524.09  │ 524.09  │ 524.09  │
│ 8       │ 'date_selection_ms'          │ 1     │ 277.67  │ 277.67  │ 277.67  │ 277.67  │ 277.67  │ 277.67  │
│ 9       │ 'slot_selection_ms'          │ 1     │ 182.59  │ 182.59  │ 182.59  │ 182.59  │ 182.59  │ 182.59  │
│ 10      │ 'form_fill_ms'               │ 1     │ 275.24  │ 275.24  │ 275.24  │ 275.24  │ 275.24  │ 275.24  │
│ 11      │ 'form_validation_ms'         │ 1     │ 106.25  │ 106.25  │ 106.25  │ 106.25  │ 106.25  │ 106.25  │
│ 12      │ 'detection_to_form_ready_ms' │ 1     │ 2601.64 │ 2601.64 │ 2601.64 │ 2601.64 │ 2601.64 │ 2601.64 │
│ 13      │ 'booking_attempt_total_ms'   │ 1     │ 12034.9 │ 12034.9 │ 12034.9 │ 12034.9 │ 12034.9 │ 12034.9 │
└─────────┴──────────────────────────────┴───────┴─────────┴─────────┴─────────┴─────────┴─────────┴─────────┘

Session summary / counters:
┌─────────┬─────────────────────────────┬───────┬─────────────────────────┐
│ (index) │ metric                      │ total │ details                 │
├─────────┼─────────────────────────────┼───────┼─────────────────────────┤
│ 0       │ 'http_requests_total'       │ 1     │ 'ok: 1 (100%), ok=1'    │
│ 1       │ 'slots_detected_total'      │ 1     │ 'new=1'                 │
│ 2       │ 'booking_attempts_total'    │ 1     │ 'challenge_failed=1'    │
│ 3       │ 'turnstile_events_total'    │ 1     │ 'baslat:client_error=1' │
│ 4       │ 'telegram_deliveries_total' │ 0     │ '-'                     │
└─────────┴─────────────────────────────┴───────┴─────────────────────────┘
```

---

## Local State Files (`data/`)

All state files are excluded from Git (`.gitignore`):

- `data/state.json` — latest confirmed slot states for the CLI monitor.
- `data/available_slots.txt` — chronological log of newly appeared and increased spots (`AVAILABLE_NEW`, `AVAILABLE_RETURNED`, `AVAILABLE_INCREASE`).
- `data/request-state.db` — SQLite store for latest snapshots, coordinator pauses, and `booking:live` attempt state.
- `data/collector-lock.db` — inter-process collector lock (active when `IS_REAL=true`).
- `data/monitor.db` — Telegram bot SQLite database (users, trackings, delivery queue).
- `data/booking/` — encrypted `npm run booking` profiles (`AES-256-GCM`).

---

## CI (`.github/workflows/ci.yml`)

Every `push` to `main` and `pull_request` targeting `main` runs:
1. `npm ci`
2. `npx playwright install --with-deps chromium`
3. `npm run build` (`tsc --noEmit`)
4. `npm test` (`vitest run`)
5. `docker compose config -q`
6. `docker build -t tirparklari-monitor:ci .`

---

## License

This project is licensed under the [MIT License](./LICENSE).
