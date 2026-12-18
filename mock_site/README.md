# Hamzabeyli Mock Site (`mock_site/`)

[← Root README](../README.md) · [Telegram Bot](../tg_bot/README.md) · [CLI Utilities](../cli/README.md)

A local DOM- and API-compatible clone of `https://tirparklari.com.tr/randevu/al?park=hamzabeyli&lang=uk`. Built for safe development, debugging, and E2E testing of `tg_bot/`, `cli/`, and `booking:live` without putting load on the live site or creating real bookings.

---

## Module Structure

| File | Purpose |
|---|---|
| `mock_site/server.ts` | HTTP server (`node:http`), static assets, public booking endpoints, `/admin/api/*`, and fault injection |
| `mock_site/state.ts` | State model: fixed 4-day window (`Europe/Istanbul`), 48 slots/day, flashes, validation, holds, OTP, and confirmed bookings |
| `mock_site/proxy.ts` | `RealDataProxy` — cached client for live `tirparklari.com.tr` data (`10–300 s` TTL, snapshot to Mock, full `err.cause`) |
| `mock_site/turnstile.ts` | `TurnstileService` — 5 Cloudflare Turnstile modes and server-side `siteverify` (`action="baslat"`) |
| `mock_site/public/index.html` | Main booking page (`/randevu/al?park=hamzabeyli&lang=uk`) |
| `mock_site/public/admin.html` | Full-screen admin panel (`/admin`) with 6 tabs |
| `mock_site/public/randevu.js` | Booking form logic, CSRF, Turnstile widget, `<dialog id="kapiOnay">`, OTP timer |
| `mock_site/public/admin.js` | Interactive UI for all 6 `/admin` tabs with cross-tab sync via `BroadcastChannel('tirparklari-mock-admin')` |
| `mock_site/public/site.css` | Shared styles for the booking page and admin panel |

---

## Startup and URLs

### Locally

```sh
npm run mock:site
```

Runs with Node.js `--use-system-ca` so `RealDataProxy` validates TLS certificates against `https://tirparklari.com.tr` on Windows.

> **Console vs. log file:** In the terminal, `mock:site` prints **only `WARN` and `ERROR`** lines (no `INFO` spam), while `logs/monitor.log` records all events matching `LOG_LEVEL`.

### With Docker

```sh
docker compose up -d
```

### URLs

- **Booking page:** `http://localhost:8787/randevu/al?park=hamzabeyli&lang=uk` (`/` redirects here)
- **Admin panel:** `http://localhost:8787/admin`
- **Runtime status (healthcheck):** `http://localhost:8787/api/v1/mock/runtime`
- **Rate-limit / overload page:** `http://localhost:8787/randevu/yogun`

To point `tg_bot/`, `cli/`, and `booking:live` at the Mock site, set in `.env`:

```env
IS_REAL=false
MOCK_BASE_URL=http://localhost:8787
```

---

## Main Booking Page (`/randevu/al`)

The page reproduces the 3-step booking flow:

1. **Step 1 — Date, time, and vehicle details:**
   - Select one of the 4 date tabs (`#gunSekmeleri`) and a 30-minute slot (`#slotIzgara`, intervals formatted with en-dash `–`).

   ![Step 1: date tabs and morning slots](./screenshots/011-booking-page.jpg)

   - Fill in tractor plate, trailer plate (or `У мене немає причепа` — No trailer), cargo status (`З вантажем` / `Без вантажу` — Loaded / Unloaded), document type (`T1` / `ATA`), MRN, category, and nationality.

   ![Step 1: afternoon/evening slots and vehicle form](./screenshots/012-booking-page.jpg)

   - Enter phone country and number (confirmation channel is **WhatsApp** only), check the mandatory rules checkbox `#inUyari` (`Прочитав(ла) і погоджуюся з правилами.` — I have read and agree to the rules), complete Turnstile if active, and click `Надіслати код у WhatsApp` (Send code via WhatsApp).

   ![Step 1: phone, WhatsApp, mandatory #inUyari, Turnstile, and submit](./screenshots/013-booking-page.jpg)

   > **QA cleanups (Stage 6.5):** `Tır Parkları` in the header links back to `/randevu/al?park=hamzabeyli&lang=uk`, and `/admin ↗` opens the admin panel directly. The `#inUyari` checkbox is enforced **always**, even when relaxed validation is enabled in `/admin`.

2. **Step 2 — Border gate confirmation & OTP verification:**
   - Clicking submit opens `<dialog id="kapiOnay">` to confirm the **Hamzabeyli** border gate, sends `POST /randevu/al?handler=Baslat`, and switches to `#viewOtp` with the hold countdown timer (`#otpKalan`).

   ![Step 2: OTP verification #viewOtp with hold timer](./screenshots/021-otp-step.jpg)

3. **Step 3 — Booking confirmed:**
   - Submitting the 6-digit OTP (`POST /randevu/al?handler=Dogrula`) transitions to `#viewDone` showing the booking code (e.g., `HB-20261220-0002`) and QR code.

   ![Step 3: Booking confirmed #viewDone with HB-20261220-0002 and QR code](./screenshots/022-otp-step.jpg)

---

## 6 Admin Panel Tabs (`/admin`)

All changes in `/admin` apply immediately on the fly without restarting `mock_site`, `tg_bot`, or `cli`, and open `/randevu/al` tabs stay synchronized via `BroadcastChannel`.

### 1. Data Source & Proxy (`1. Джерело даних і Proxy`)
- Switches between `Mock-дані` (Mock data) and `Реальні дані (Proxy)` (Real data via Proxy).
- **Proxy cache interval (`10–300` s):** caches `GET /api/v1/randevu/musaitlik/hamzabeyli` responses from `tirparklari.com.tr` with in-flight request deduplication.
- Displays last fetch timestamp, HTTP status, or full `err.cause` error details.
- Button `Зробити знімок реальних даних у Mock` (Snapshot real data into Mock) (`POST /admin/api/proxy/snapshot`) copies live availability into local Mock state for editing.
- In Proxy mode, local holds (`external: true`) are overlaid on top of live slot counts without sending anything to the live site.

![Admin panel Tab 1: Data Source & Proxy](./screenshots/03-admin-tab-proxy.jpg)

### 2. Days & Slots Management (`2. Керування днями та слотами`)
- Selects a day from the fixed 4-day window (`Europe/Istanbul`).
- **Day presets:** `Зайняти весь день (0)` (Fill all day to 0), `Відкрити 3 випадкові` (Open 3 random), `Скинути день` (Reset day).
- **`Спалах слота на N секунд` (Flash slot for N seconds):** three labeled inputs — `Час / інтервал` (Time / slot), `Тривалість (с)` (Duration in seconds, `1–600`), and `Кількість місць` (Spot count, `1–10`). Temporarily opens a slot and restores its previous state when the timer expires (ideal for testing bot/CLI reactivity and `SLOT_DISAPPEARED` in `booking:live`).
- **Click-to-edit grid:** left-click cycles `0 → 2 → 5 → 0`; `Shift+click` or right-click sets `0` immediately.
- **Past slots:** slots whose start time has already passed in Turkey time are labeled `Час минув` (Time passed) and `disabled` (the server also rejects edits with HTTP `409 slot_expired`).

![Admin panel Tab 2: Days & Slots Management](./screenshots/04-admin-tab-slots.jpg)

### 3. Validation, Hold & OTP (`3. Валідація, утримання та OTP`)
- **Form validation:** `Валідація: Увімкнено` (Validation: Enabled / strict — enforces field formats and `libphonenumber-js` on both frontend and backend) ↔ `Спрощено (без перевірок)` (Relaxed / no checks — speeds up manual tests; `#inUyari` remains mandatory).
- **Hold duration (`holdSeconds`):** OTP session lifetime (`5–86400` s, default `MOCK_DEFAULT_HOLD_SECONDS=360`).
- **OTP mode:** `Фіксований` (Fixed — uses `MOCK_DEFAULT_OTP`, default `123456`) or `Випадковий (6 цифр)` (Random 6 digits — visible in Tab 6).

![Admin panel Tab 3: Validation, Hold & OTP](./screenshots/05-admin-tab-validation.jpg)

### 4. Cloudflare Turnstile (`4. Cloudflare Turnstile`)
Supports **5 verification modes** (`mock_site/turnstile.ts`) with server-side `https://challenges.cloudflare.com/turnstile/v0/siteverify` and `action="baslat"` checks:

| Mode | Site Key | Secret Key | Behavior |
|---|---|---|---|
| `off` | *(none)* | *(none)* | Local stub: client generates a local token, `siteverify` skips network and succeeds |
| `test_pass` | `1x00000000000000000000AA` | `1x0000000000000000000000000000000AA` | Official Cloudflare test keys: always passes |
| `test_block` | `2x00000000000000000000AB` | `2x0000000000000000000000000000000AA` | Official Cloudflare test keys: always blocks (`CHALLENGE_FAILED`) |
| `test_interactive` | `3x00000000000000000000FF` | `1x0000000000000000000000000000000AA` | Official Cloudflare test keys: requires interactive browser click |
| `custom` | `TURNSTILE_SITE_KEY` from `.env` | `TURNSTILE_SECRET_KEY` from `.env` | Live Cloudflare keys configured for `localhost` |

Also displays the latest `siteverify` result card (`SUCCESS`/`FAILED`, mode, duration in ms, `error-codes`, `action`, `hostname`, `challenge_ts`).

![Admin panel Tab 4: Cloudflare Turnstile](./screenshots/06-admin-tab-turnstile.jpg)

### 5. Fault Injection (`5. Симулятор збоїв (Fault Injection)`)
Controls `GET /api/v1/randevu/musaitlik/hamzabeyli` responses to test resilience of the bot, CLI, and `booking:live`:
- `none` — normal `HTTP 200` (JSON).
- `http_429` — `HTTP 429` with `Retry-After: 10`.
- `http_503` — `HTTP 503` (`service_unavailable`).
- `html_response` — `HTTP 200` returning `text/html` instead of JSON.
- `delay` — artificial response delay (`0–30000` ms).

![Admin panel Tab 5: Fault Injection](./screenshots/07-admin-tab-faults.jpg)

### 6. Active Holds & Bookings (`6. Активні утримання (Hold) та бронювання`)
- **Active holds table:** date/slot, tractor plate, **OTP code**, remaining seconds, and `Скинути` (Release) button (`DELETE /admin/api/holds/:otpId`).
- **Confirmed bookings table:** booking code (`HB-YYYYMMDD-NNNN`, e.g., `HB-20261220-0002`), date/slot, tractor/trailer, masked phone, and `Очистити` (Clear) button (`DELETE /admin/api/bookings`).

![Admin panel Tab 6: Active Holds & Bookings](./screenshots/08-admin-tab-holds.jpg)

---

## HTTP API Reference

### Public & Booking Endpoints

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/` | Redirects (`302`) to `/randevu/al?park=hamzabeyli&lang=uk` |
| `GET` | `/randevu/al?park=hamzabeyli&lang=uk` | Renders the main booking HTML page with a fresh CSRF token |
| `GET` | `/admin` | Serves the 6-tab admin panel UI |
| `GET` | `/randevu/yogun` | Renders the overload / HTTP 429 information page |
| `GET` | `/api/v1/randevu/musaitlik/hamzabeyli?gun=YYYY-MM-DD` | Returns slot availability JSON (or simulated fault / Proxy data) |
| `GET` | `/api/v1/mock/runtime` | Returns runtime config (`validationEnabled`, `otpMode`, `dataSource`, `turnstile`) |
| `POST` | `/randevu/al?handler=Oturum` | Validates session (requires `RequestVerificationToken` header) |
| `POST` | `/randevu/al?handler=Baslat` | Starts a hold (requires `RequestVerificationToken` and `x-turnstile` headers) |
| `POST` | `/randevu/al?handler=Dogrula` | Verifies OTP code and creates a confirmed booking |
| `POST` | `/randevu/al?handler=TekrarGonder` | Resends OTP code after the resend cooldown expires |

### Admin API (`/admin/api/*`)

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/admin/api/state` | Returns full admin snapshot (config, days, slots, flashes, proxy, Turnstile, holds, bookings) |
| `PATCH` | `/admin/api/config` | Updates `dataSource`, `proxyIntervalSec`, `validationEnabled`, `holdSeconds`, `otpMode`, `fixedOtp`, `turnstileMode`, `faultMode`, `faultDelayMs`, `resendCooldownSeconds` |
| `POST` | `/admin/api/slot` | Updates a single slot (`date`, `baslangicDakika`, `kalan`, `acik`, `kapali`) |
| `POST` | `/admin/api/day/preset` | Applies a day preset (`fill_all`, `random_open`, `reset`, `flash_slot`) |
| `POST` | `/admin/api/proxy/snapshot` | Fetches live availability and saves it into Mock state |
| `DELETE` | `/admin/api/holds/:otpId` | Releases an active hold immediately |
| `DELETE` | `/admin/api/bookings` | Clears all confirmed bookings |
