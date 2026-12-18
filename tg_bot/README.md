# Telegram Bot (`tg_bot/`)

[← Root README](../README.md) · [CLI Utilities](../cli/README.md) · [Mock Site](../mock_site/README.md)

A multi-user Telegram bot built with **grammY** (long polling) and **SQLite** (`node:sqlite`) that monitors slot availability at the Hamzabeyli TIR parking in private chats.

> **Language split:** All Telegram messages and UI buttons are in Ukrainian. Console output, `logs/monitor.log`, and `logs/users.log` are written in English with ASCII units (`ms`, `s`, `m`).

---

## Module Structure

| File | Purpose |
|---|---|
| `tg_bot/index.ts` | Entry point: validates `.env` and token, initializes `RequestCoordinator`, `Repository`, `SharedMonitor`, `Notifications`, and starts long polling |
| `tg_bot/bot.ts` | Commands (`/start`, `/menu`, `/cancel`), main reply keyboard, period-creation flow, and inline tracking controls |
| `tg_bot/monitor.ts` | `SharedMonitor`: shared polling scheduler, state comparison, and `INITIAL`, `OPENED`, `CHANGE`, `URGENT` notification generation |
| `tg_bot/notifications.ts` | `Notifications`: persistent delivery queue, Telegram 429 (`retry_after`) handling, `UNCERTAIN` state, and cleanup of prior `CHANGE` messages |
| `tg_bot/database.ts` | `Repository`: SQLite schema (`monitor.db`, WAL, foreign keys, `user_version=1`), CRUD for users, trackings, slot states, and deliveries |

---

## Token Setup and `.env`

1. Create `.env` from `.env.example` (if not already present) and save it in **UTF-8**.
2. Obtain a bot token from `@BotFather` and add it to `.env`:

```env
TELEGRAM_ENABLED=true
TELEGRAM_BOT_TOKEN=123456789:AA...your_token...
```

> **Security:** Never paste the token into code, reports, or public logs. The logger automatically masks tokens as `[REDACTED_TOKEN]`, and `.env` is excluded via `.gitignore`.

> **Windows CMD / PowerShell note:** If an empty `TELEGRAM_BOT_TOKEN` environment variable is set in your current shell session, it overrides `.env`. Clear it first:
> - **CMD:** `set TELEGRAM_BOT_TOKEN=`
> - **PowerShell:** `Remove-Item Env:TELEGRAM_BOT_TOKEN -ErrorAction SilentlyContinue`

### Relevant `.env` Variables

| Variable | Default | Description |
|---|---|---|
| `IS_REAL` | `true` | `true` — live `tirparklari.com.tr`; `false` — local Mock site (`MOCK_BASE_URL`) |
| `TELEGRAM_ENABLED` | `true` | Allows starting `npm run bot` |
| `TELEGRAM_BOT_TOKEN` | *(empty)* | Telegram bot token (required) |
| `DATABASE_PATH` | `./data/monitor.db` | Path to the bot SQLite database |
| `POLL_INTERVAL_SECONDS` | `60` | Polling interval for general trackings (`GENERAL`) |
| `PERIOD_POLL_INTERVAL_SECONDS` | `10` | Polling interval for period trackings (`PERIOD`) |
| `DEFAULT_URGENT_NOTIFICATIONS` | `false` | Default urgent notification state for newly created periods |
| `LOG_LEVEL` | `info` | Minimum log severity (`debug`, `info`, `warn`, `error`) |
| `LOG_RETENTION_DAYS` | `30` | Retention period in days for rotated logs |

---

## Running the Bot

### Locally

```sh
npm run bot
```

Expected console output on startup:

```text
Telegram bot started. Press Ctrl+C to stop.
```

Stop with `Ctrl+C` (gracefully stops polling, waits for active tasks, and closes SQLite).

### With Docker Compose (`docker-compose.yml`)

```sh
docker compose up -d
docker compose logs -f tg-bot
```

Inside the Docker network, `tg-bot` waits for `mock-site` (`condition: service_healthy`) and connects to `http://mock-site:8787` when `IS_REAL=false` (via `MOCK_BASE_URL` override). When `IS_REAL=true`, it connects directly to `https://tirparklari.com.tr`. Shared `./data` and `./logs` volumes persist the database and logs on the host.

---

## Commands and User Workflows

The bot operates **in private chats only**.

### Slash Commands

- `/start` — registers the user, clears any unfinished draft, and displays the main menu (`Оберіть дію:` — Choose an action).
- `/menu` — clears any unfinished draft and returns the main reply keyboard.
- `/cancel` — cancels the current period-creation step and returns to the main menu.

![Telegram bot main menu](./screenshots/01-main-menu.jpg)

### Main Menu Buttons

1. **`🔍 Перевірити місця` (Check availability)**
   Checks all 4 days in the current `Europe/Istanbul` window via `monitor.getDates()` (reusing fresh cache or deduplicating with an in-flight request) and sends a formatted summary of open slots (`🔍 Hamzabeyli — доступні місця`).

   ![Check availability output](./screenshots/02-check-availability.jpg)

2. **`🌍 Відстежувати всі дні` (Track all days)**
   Creates a single `GENERAL` tracking per user (enforced by a unique index in SQLite). Sends an initial snapshot after the first check and subsequently notifies on newly opened, increased, decreased, or sold-out slots until manually deleted.

3. **`📅 Відстежувати період` (Track a period)**
   Step-by-step dialog to create a `PERIOD` tracking:
   - Step 1: Enter date in `DD.MM.YYYY` format (future dates outside the current 4-day window are accepted and stored as `WAITING_FOR_DATE`, activating automatically once the date opens on the site).
   - Step 2: Enter time range `HH:mm-HH:mm` (up to `24:00`).
   - Step 3: Confirm with the inline button `Створити відстеження` (Create tracking) or `Скасувати` (Cancel).

   > **Key difference from CLI `watch:period`:** The Telegram bot only includes 30-minute slots that **fit completely** inside the selected period (`slot.start >= period.start && slot.end <= period.end`). For example, `18:15-20:00` does **not** include `18:00–18:30`. Slots that have already started in Turkey time are excluded. Expired periods are automatically removed and trigger a completion message.

   ![Create a period tracking](./screenshots/03-create-period.jpg)

4. **`📋 Мої відстеження` (My trackings)**
   Lists active and waiting trackings with inline actions:
   - `Переглянути` (View) — shows current availability for that tracking.
   - `Видалити` (Delete) — deletes the tracking after confirmation (`Так, видалити` — Yes, delete).
   - `Гучне сповіщення: увімкнути / вимкнути` (Urgent alert: enable / disable) — toggles `URGENT` mode (`PERIOD` trackings only).

   If any deliveries are in the `UNCERTAIN` state, a `Повторити надсилання` (Retry delivery) button appears at the top of the list.

   ![My trackings list](./screenshots/04-my-trackings.jpg)

---

## Notifications, Scheduler, and Reliability

- **Scheduler tick:** `pollTickMs = min(1000, interval, periodInterval)` — checks due dates every `1 s` and only polls dates needed by active trackings.
- **Delivery queue (`deliveries`) message types:**
  - `INITIAL` — initial state when an active tracking is created.
  - `OPENED` — a date that was in `WAITING_FOR_DATE` has opened on the site.
  - `CHANGE` — slot-level change (`🟢 З’явилися вільні місця!` / Spots appeared, `🟢 З’явилися додаткові місця!` / Additional spots appeared, `🔴 Місця закінчилися.` / Spots sold out, `🔄 Кількість місць зменшилася.` / Spot count decreased). After sending a new `CHANGE` message, the bot attempts to delete the previous message for the same slot (Telegram Bot API allows deleting messages up to **48 hours** old).
  - `URGENT` — consolidated alert (`🚨 УВАГА! З’ЯВИЛИСЯ ВІЛЬНІ МІСЦЯ!` — Attention! Free spots appeared!) combining all new or increased slots in a cycle for periods with urgent alerts enabled.

  ![Availability notifications: spots appeared and spots gone](./screenshots/05-notifications.jpg)

  ![Availability notifications: spots gone and spot count decreased](./screenshots/051-notifications.jpg)

- **Telegram error handling:**
  - On `HTTP 429` (`retry_after`), the queue pauses until the specified deadline and retries automatically.
  - On an ambiguous network failure or crash during `sendMessage`, the delivery is marked `UNCERTAIN` and is **not** retried automatically (preventing hidden duplicates); the user can manually retry it from `📋 Мої відстеження` (My trackings).

---

## SQLite Database (`data/monitor.db`)

The database runs with `PRAGMA foreign_keys=ON` and `PRAGMA journal_mode=WAL` (`user_version = 1`):

- `users` — internal user ID, `telegram_user_id`, `chat_id`, activity timestamps.
- `trackings` — active and waiting trackings (`GENERAL` / `PERIOD`, `status`, `urgent`, `initialized`).
- `slot_states` — last known slot counts for change detection (`comparable` is reset on restart until a fresh response arrives).
- `notification_messages` — `message_id` of the latest `CHANGE` message per slot for replacement cleanup.
- `deliveries` — persistent delivery queue (`PENDING`, `SENDING`, `UNCERTAIN`).
- `service_state` — tracking ID sequence and global `telegram_retry_until`.

To back up the database, stop the bot and copy `data/monitor.db` together with `monitor.db-wal` and `monitor.db-shm` (if present).

---

## Logs and Metrics

- **`logs/users.log`** — user actions and delivery outcomes:

```text
[2026-12-18 11:05:01 +03:00] [INFO] [tg_bot] user=1 action=registered
[2026-12-18 11:05:02 +03:00] [INFO] [tg_bot] user=1 action=start
[2026-12-18 11:05:08 +03:00] [INFO] [tg_bot] user=1 action=check
[2026-12-18 11:05:19 +03:00] [INFO] [tg_bot] user=1 tracking=21 action=tracking_created type=PERIOD
[2026-12-18 11:05:20 +03:00] [INFO] [tg_bot] user=1 tracking=21 action=notification_attempt kind=INITIAL
[2026-12-18 11:05:20 +03:00] [INFO] [tg_bot] user=1 tracking=21 action=notification_sent kind=INITIAL
[2026-12-18 11:06:10 +03:00] [INFO] [tg_bot] user=1 tracking=21 action=tracking_deleted
```

- **`logs/monitor.log`** — bot startup/shutdown, background HTTP requests, and detected slot changes:

```text
[2026-12-18 11:04:58 +03:00] [INFO] [tg_bot] Telegram bot starting (mode: mock, interval: 1 m, period: 10 s, delay: 0 ms, target: http://localhost:8787).
[2026-12-18 11:05:20 +03:00] [INFO] [http] 2026-12-18: checked in 19 ms - available slots: 1 (2 spots).
[2026-12-18 11:05:30 +03:00] [INFO] [monitor] 2026-12-18 15:00-15:30: spots changed (0 -> 2).
```

- **Metrics in `logs/metrics.jsonl`:** `telegram_queue_wait_ms`, `telegram_send_ms`, `detection_to_telegram_sent_ms`, `event_processing_ms`, and the `telegram_deliveries_total` counter (`sent`, `rate_limited`, `uncertain`). View via `npm run metrics -- --last`.
