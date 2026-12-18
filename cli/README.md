# CLI Utilities (`cli/`)

[← Root README](../README.md) · [Telegram Bot](../tg_bot/README.md) · [Mock Site](../mock_site/README.md)

All terminal entry points live in `cli/` and share the core modules in `src/` (`.env` / `IS_REAL` configuration, `RequestCoordinator`, `Logger`, and `MetricsRecorder`).

> **Terminal language:** All console input/output and log files are in **English** with ASCII units (`ms`, `s`, `m`) to avoid encoding issues in Windows PowerShell and CMD.

## Command Summary

| Command | Script / File | Mode | Docker (`profiles: ["cli"]`) |
|---|---|---|---|
| `npm run once` | `cli/index.ts --once` | Single check of the 4-day window | `docker compose run --rm cli npm run once` |
| `npm start` | `cli/index.ts` | Continuous monitoring of all days | `docker compose run --rm cli npm start` |
| `npm run watch:period` | `cli/index.ts --period` | Interactive monitoring of a date and period | `docker compose run --rm -it cli npm run watch:period` |
| `npm run booking:live` | `cli/live-cli.ts` (+ `booking-live.cmd`) | Live slot search and booking assistant in Chromium | Runs **locally on Windows** (GUI Chromium) |
| `npm run booking` | `cli/booking.ts` | Legacy safe form-preparation mode (POST blocked) | Locally (GUI Chromium) |
| `npm run metrics` | `cli/metrics-report.ts` | Aggregate report from `logs/metrics.jsonl` | `docker compose run --rm cli npm run metrics -- --last` |
| `npm run monitoring:resume` | `cli/resume.ts` | Clear saved pause in `data/request-state.db` | `docker compose run --rm cli npm run monitoring:resume` |

---

## `npm run once`

Performs a single check of all dates in the current 4-day window (`FALLBACK_DAYS=4`, `Europe/Istanbul` time) without planned spacing between GETs, then exits.

- Exit code `0` if all dates succeeded.
- Exit code `1` if any date failed or returned incomplete data.

**Sample output (spots available):**

```text
> tirparklarimonitor@1.0.0 once
> node --use-system-ca --import tsx cli/index.ts --once

Checking Hamzabeyli availability...
Hamzabeyli - available spots
Checked: 18/12/2026, 11:10 (TR)

18.12.2026 - available spots (5):
  14:00-14:30 - 2 spots
  15:30-16:00 - 3 spots
```

**Sample output (no spots available):**

```text
Checking Hamzabeyli availability...
No available spots.
```

**Sample output when `IS_REAL=false` and the local `mock_site` is not running:**

```text
Checking Hamzabeyli availability...
Network error (code ECONNREFUSED) - local mock_site at http://localhost:8787 is not running. Start it with "npm run mock:site" or "docker compose up -d"
Hamzabeyli - available spots
Checked: 18/12/2026, 11:11 (TR)

Warning: check is incomplete; some data is unknown or unavailable.
```

**Corresponding `logs/monitor.log` entries:**

```text
[2026-12-18 11:10:02 +03:00] [INFO] [app] Monitor started (mode: mock, interval: 1 m, delay: 0 ms, target: http://localhost:8787).
[2026-12-18 11:10:02 +03:00] [INFO] [http] 2026-12-18: checked in 18 ms - available slots: 2 (5 spots).
[2026-12-18 11:10:02 +03:00] [INFO] [http] 2026-12-19: checked in 12 ms - no available spots.
[2026-12-18 11:10:02 +03:00] [INFO] [monitor] Summary: checked 4/4; ok=4, errors=0; open_slots=2, open_spots=5, new_events=2.
[2026-12-18 11:10:02 +03:00] [INFO] [app] Monitor stopped.
```

---

## `npm start`

Runs continuous monitoring of all dates with `POLL_INTERVAL_SECONDS` (default `60 s`). After the initial snapshot, it prints updates to the console only when open slots, tracked dates, or completeness change. Newly opened or increased slots are also appended to `data/available_slots.txt`.

Setting `VERBOSE=true` in `.env` echoes log lines matching `LOG_LEVEL` and above to the console. Stop with `Ctrl+C`.

**Sample output (availability change on the second cycle):**

```text
Checking Hamzabeyli availability...
No available spots.
[11:12:04] AVAILABILITY UPDATE

18.12.2026 - available spots (2):
  16:00-16:30 - 2 spots

Changes:
  18.12.2026 16:00-16:30: 0 -> 2 (new open slot)
^C
Monitoring stopped.
```

**Corresponding `logs/monitor.log` entries:**

```text
[2026-12-18 11:11:04 +03:00] [INFO] [http] 2026-12-18: checked in 16 ms - no available spots.
[2026-12-18 11:12:04 +03:00] [INFO] [http] 2026-12-18: checked in 14 ms - available slots: 1 (2 spots).
[2026-12-18 11:12:04 +03:00] [INFO] [monitor] 2026-12-18 16:00-16:30: spots appeared (0 -> 2).
[2026-12-18 11:12:04 +03:00] [INFO] [monitor] Summary: checked 4/4; ok=4, errors=0; open_slots=1, open_spots=2, new_events=1.
[2026-12-18 11:12:15 +03:00] [INFO] [app] Monitor stopped.
```

---

## `npm run watch:period`

Interactively prompts for a date `DD.MM.YYYY` within the current 4-day window and a time range `HH:mm-HH:mm` (up to `24:00`), then polls **only the selected date** every `PERIOD_POLL_INTERVAL_SECONDS` (default `10 s`). Automatically stops when the period ends in Turkey time or the date leaves the window.

> **Overlap rule in `watch:period`:** Shows every 30-minute slot that **at least partially overlaps** the selected range (`slot.start < period.end && slot.end > period.start`). For example, `20:01-20:02` includes `20:00-20:30`. Touching at a boundary (`14:00-14:30` vs `14:30-15:00`) is not an overlap. (By contrast, the Telegram bot requires the slot to fit completely inside the period.)

**Sample session:**

```text
Enter date (DD.MM.YYYY): 18.12.2026
Enter period (HH:mm-HH:mm): 14:00-18:00
Checking Hamzabeyli availability...
Hamzabeyli - available spots
Checked: 18/12/2026, 11:15 (TR)
Monitoring: 18.12.2026, 14:00-18:00

18.12.2026 - available spots (2):
  14:00-14:30 - 2 spots
```

**Corresponding `logs/monitor.log` entries:**

```text
[2026-12-18 11:15:01 +03:00] [INFO] [app] Monitor started (mode: mock, interval: 10 s, delay: 0 ms, target: http://localhost:8787).
[2026-12-18 11:15:01 +03:00] [INFO] [http] 2026-12-18: checked in 11 ms - available slots: 1 (2 spots).
```

---

## `npm run booking:live` / `booking-live.cmd`

Automated live booking assistant powered by Playwright Chromium (`headless: false`). It searches for an open slot across a date or date range, fills the booking form on the target site (`mock_site` when `IS_REAL=false` or `tirparklari.com.tr` when `IS_REAL=true`), guides border-gate confirmation and Turnstile verification, and tracks the OTP countdown timer.

### Setup

- Install Playwright Chromium once: `npx playwright install chromium`.
- On Windows, launch via `booking-live.cmd` (double-click or terminal — automatically sets UTF-8 `chcp 65001` and runs `npm run booking:live`).
- When `mock_site` runs in Docker (`docker compose up -d`), local `booking:live` on Windows connects directly to `http://localhost:8787`.

### Input Prompts and Validation

- The date prompt displays **dynamic today/tomorrow examples in `Europe/Istanbul`** and accepts `YYYY-MM-DD` or `DD.MM.YYYY`, either a single date or a `..` range.
- All fields are validated locally before searching; invalid entries produce a multi-line breakdown per field (`LiveValidationError`):

```text
Date (YYYY-MM-DD or DD.MM.YYYY, single date or range "..", e.g. 2026-12-18 or 18.12.2026..19.12.2026) 18.12.2026..19.12.2026
Start HH:mm 14:00
End HH:mm (up to 24:00) 20:00
Tractor plate AA1234BB
Has trailer? [y/n] y
Trailer plate AA5678XX
Has cargo? [y/n] y
Document 1 = Transit Declaration (T1), 2 = ATA / TIR Carnet
Value [1] 1
MRN
...
Phone country ...
Value [UA] UA
Phone number 123
Form validation failed. Reasons:
>>> Invalid MRN: required for Transit Declaration (T1)
>>> Invalid phone number: too short for country UA (+380)
Please re-enter the form details.
```

### Lifecycle States

1. `INITIALIZING` — prints `mode` (`mock`/`real`), `interval`, and `target`.
2. `SEARCHING` / `WAITING_FOR_DATE` / `WAITING_FOR_COOLDOWN` — polls for an available 30-minute slot that fits completely inside the requested time range.
3. `PREPARING_FORM` — slot found; launches visible Chromium and fills the form.
4. `AWAITING_CONFIRMATION` — form is ready; the operator verifies fields, rules (`#inUyari`), and the border gate modal (`<dialog id="kapiOnay">`), then submits in the browser.
5. `SUBMISSION_PENDING` → `HOLD_ACTIVE` — after `POST ?handler=Baslat`, emits a terminal bell (`\x07`) and displays the hold countdown (`Hold remaining: 05:59`); the operator enters the 6-digit OTP code in the browser.
6. `VERIFYING_OTP` → `BOOKED` (prints booking number) or `EXPIRED` / `SLOT_DISAPPEARED` / `CHALLENGE_FAILED` / `UNKNOWN`.

> **If a previous attempt ended in `UNKNOWN`:** On the next run, `booking:live` prompts you to check "My Bookings" and type `VERIFIED` to clear the attempt lock in `data/request-state.db`.

**Sample console output of a successful `booking:live` session:**

```text
INITIALIZING | mode: mock, interval: 10 s, target: http://localhost:8787
...
Confirm details and start searching? [y/n] y
2026-12-18 14:00-14:30 2 spots | 18/12/2026, 11:20:05 (TR)
Hamzabeyli | Spot is not reserved. Availability may change.
http://localhost:8787/randevu/al?park=hamzabeyli&lang=uk
PREPARING_FORM 2026-12-18 14:00-14:30 | slot found (2 spots), opening booking form.
AWAITING_CONFIRMATION | verify form, rules, and border gate. Confirm submission in browser.
SUBMISSION_PENDING
HOLD_ACTIVE | slot held for 06:00 - check WhatsApp on main phone and enter code in browser.
Hold remaining: 06:00
Hold remaining: 05:55
VERIFYING_OTP
BOOKED 2026-12-18 14:00-14:30 | Booking number: HB-20261218-0001 (total: 18.2 s)
Booking number: HB-20261218-0001
Review the result in the browser. Press Enter to finish.
WAIT_ENDED reason=booked | Booking confirmed.
```

**Corresponding `logs/monitor.log` entries:**

```text
[2026-12-18 11:20:05 +03:00] [INFO] [http] 2026-12-18: checked in 22 ms - available slots: 1 (2 spots).
[2026-12-18 11:20:05 +03:00] [INFO] [live] PREPARING_FORM 2026-12-18 14:00-14:30 | slot found (2 spots), opening booking form.
[2026-12-18 11:20:07 +03:00] [INFO] [browser] Form filled and verified in 2.15 s (browser: 355 ms, page: 490 ms).
[2026-12-18 11:20:07 +03:00] [INFO] [turnstile] Turnstile check passed in 610 ms.
[2026-12-18 11:20:07 +03:00] [INFO] [live] AWAITING_CONFIRMATION | verify form, rules, and border gate. Confirm submission in browser.
[2026-12-18 11:20:14 +03:00] [INFO] [live] SUBMISSION_PENDING
[2026-12-18 11:20:14 +03:00] [INFO] [live] HOLD_ACTIVE | slot held for 06:00 - check WhatsApp on main phone and enter code in browser.
[2026-12-18 11:20:22 +03:00] [INFO] [live] VERIFYING_OTP
[2026-12-18 11:20:23 +03:00] [INFO] [live] BOOKED 2026-12-18 14:00-14:30 | Booking number: HB-20261218-0001 (total: 18.2 s)
[2026-12-18 11:20:25 +03:00] [INFO] [live] WAIT_ENDED reason=booked | Booking confirmed.
```

---

## `npm run booking`

Legacy safe form-preparation mode: blocks all non-`GET`/`HEAD` requests in the browser context and supports saving/loading encrypted job profiles (`AES-256-GCM` + `scrypt`) under `data/booking/`:

```sh
npm run booking
npm run booking -- --load "data/booking/<file>.json.enc"
```

> **Note:** Since the live site moved to WhatsApp OTP verification, `npm run booking:live` is the primary tool for form preparation, Turnstile, and OTP handling.

---

## `npm run metrics`

Reads `logs/metrics.jsonl` (NDJSON) and prints summary tables for timings (`count`, `min`, `mean`, `p50`, `p95`, `p99`, `max` in milliseconds) and session counters. It does not acquire `collector-lock.db` and can run alongside the bot.

### Arguments

```text
Usage: npm run metrics -- [path] [--last] [--mode mock|real] [--since 1h|24h]
```

- `[path]` — path to the metrics file (default `logs/metrics.jsonl`).
- `--last` — show only the most recent session matching the other filters.
- `--mode mock|real` — filter by `IS_REAL=false` (`mock`) or `IS_REAL=true` (`real`).
- `--since <N><s|m|h|d>` — time window filter, e.g., `--since 30m`, `--since 1h`, `--since 24h`, `--since 7d`.
- `--help` / `-h` — print usage help.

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

## `npm run monitoring:resume`

Clears a persisted pause (`tir_pause`) in `data/request-state.db`.

```text
Saved monitoring pause cleared.
```
If no active pause exists:
```text
No active pause or suspension found.
```
