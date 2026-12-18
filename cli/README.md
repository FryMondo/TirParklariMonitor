# CLI-утиліти (`cli/`)

[← Кореневий README](../README.md) · [Telegram-бот](../tg_bot/README.md) · [Mock-сайт](../mock_site/README.md)

Усі термінальні точки входу розташовані в `cli/` і використовують спільне ядро `src/` (конфігурація `.env` / `IS_REAL`, `RequestCoordinator`, `Logger` і `MetricsRecorder`).

> **Мова терміналу:** увесь консольний ввід/вивід і файлові логи працюють **англійською мовою** з ASCII-одиницями (`ms`, `s`, `m`), щоб уникнути проблем із кодуванням у Windows PowerShell і CMD.

## Зведена таблиця команд

| Команда | Скрипт / файл | Режим | Docker (`profiles: ["cli"]`) |
|---|---|---|---|
| `npm run once` | `cli/index.ts --once` | Одноразова перевірка 4-денного вікна | `docker compose run --rm cli npm run once` |
| `npm start` | `cli/index.ts` | Безперервний моніторинг усіх днів | `docker compose run --rm cli npm start` |
| `npm run watch:period` | `cli/index.ts --period` | Інтерактивний моніторинг дати й періоду | `docker compose run --rm -it cli npm run watch:period` |
| `npm run booking:live` | `cli/live-cli.ts` (+ `booking-live.cmd`) | Live-пошук слота й супровід бронювання у Chromium | Запускається **локально на Windows** (GUI Chromium) |
| `npm run booking` | `cli/booking.ts` | Застаріла безпечна підготовка форми (POST заблоковано) | Локально (GUI Chromium) |
| `npm run metrics` | `cli/metrics-report.ts` | Агрегований звіт по `logs/metrics.jsonl` | `docker compose run --rm cli npm run metrics -- --last` |
| `npm run monitoring:resume` | `cli/resume.ts` | Скидання збереженої паузи в `data/request-state.db` | `docker compose run --rm cli npm run monitoring:resume` |

---

## `npm run once`

Виконує одну перевірку всіх дат поточного 4-денного вікна (`FALLBACK_DAYS=4`, часовий пояс `Europe/Istanbul`) без планової затримки між GET і завершується.

- Код виходу `0`, якщо всі дати перевірені успішно.
- Код виходу `1`, якщо хоча б одна дата завершилася помилкою або повернула неповні дані.

**Приклад виводу (є вільні місця):**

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

**Приклад виводу (місць немає):**

```text
Checking Hamzabeyli availability...
No available spots.
```

**Приклад виводу, якщо `IS_REAL=false`, але локальний `mock_site` не запущений:**

```text
Checking Hamzabeyli availability...
Network error (code ECONNREFUSED) - local mock_site at http://localhost:8787 is not running. Start it with "npm run mock:site" or "docker compose up -d"
Hamzabeyli - available spots
Checked: 18/12/2026, 11:11 (TR)

Warning: check is incomplete; some data is unknown or unavailable.
```

**Відповідні записи в `logs/monitor.log`:**

```text
[2026-12-18 11:10:02 +03:00] [INFO] [app] Monitor started (mode: mock, interval: 1 m, delay: 0 ms, target: http://localhost:8787).
[2026-12-18 11:10:02 +03:00] [INFO] [http] 2026-12-18: checked in 18 ms - available slots: 2 (5 spots).
[2026-12-18 11:10:02 +03:00] [INFO] [http] 2026-12-19: checked in 12 ms - no available spots.
[2026-12-18 11:10:02 +03:00] [INFO] [monitor] Summary: checked 4/4; ok=4, errors=0; open_slots=2, open_spots=5, new_events=2.
[2026-12-18 11:10:02 +03:00] [INFO] [app] Monitor stopped.
```

---

## `npm start`

Запускає безперервний моніторинг усіх днів із кроком `POLL_INTERVAL_SECONDS` (типово `60 s`). Після першого знімка друкує оновлення в консоль лише тоді, коли змінився список вільних слотів, набір дат або повнота даних. Нові появи та збільшення місць також записуються в `data/available_slots.txt`.

Якщо задати `VERBOSE=true` у `.env`, логер дублюватиме події рівня `LOG_LEVEL` і вище прямо в консоль. Зупинка — `Ctrl+C`.

**Приклад виводу (зміна доступності у другому циклі):**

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

**Відповідні записи в `logs/monitor.log`:**

```text
[2026-12-18 11:11:04 +03:00] [INFO] [http] 2026-12-18: checked in 16 ms - no available spots.
[2026-12-18 11:12:04 +03:00] [INFO] [http] 2026-12-18: checked in 14 ms - available slots: 1 (2 spots).
[2026-12-18 11:12:04 +03:00] [INFO] [monitor] 2026-12-18 16:00-16:30: spots appeared (0 -> 2).
[2026-12-18 11:12:04 +03:00] [INFO] [monitor] Summary: checked 4/4; ok=4, errors=0; open_slots=1, open_spots=2, new_events=1.
[2026-12-18 11:12:15 +03:00] [INFO] [app] Monitor stopped.
```

---

## `npm run watch:period`

Інтерактивно запитує дату `DD.MM.YYYY` із поточного 4-денного вікна та часовий інтервал `HH:mm-HH:mm` (кінець до `24:00`), після чого опитує **лише обрану дату** з інтервалом `PERIOD_POLL_INTERVAL_SECONDS` (типово `10 s`). Автоматично завершується, коли обраний період минув за турецьким часом або дата вийшла з вікна.

> **Правило перетину в `watch:period`:** показуються всі 30-хвилинні слоти, які **хоча б частково перетинаються** із заданим періодом (`slot.start < period.end && slot.end > period.start`). Наприклад, `20:01-20:02` включає `20:00-20:30`. Дотик лише на межі (`14:00-14:30` і `14:30-15:00`) перетином не вважається. (У Telegram-боті, на відміну від `watch:period`, вимагається повне входження слота в період.)

**Приклад сесії:**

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

**Запис у `logs/monitor.log`:**

```text
[2026-12-18 11:15:01 +03:00] [INFO] [app] Monitor started (mode: mock, interval: 10 s, delay: 0 ms, target: http://localhost:8787).
[2026-12-18 11:15:01 +03:00] [INFO] [http] 2026-12-18: checked in 11 ms - available slots: 1 (2 spots).
```

---

## `npm run booking:live` / `booking-live.cmd`

Автоматизований Live-режим на базі Playwright Chromium (`headless: false`) для пошуку слота в заданому діапазоні дат і часу, заповнення форми бронювання на сайті (`mock_site` при `IS_REAL=false` або `tirparklari.com.tr` при `IS_REAL=true`), супроводу підтвердження митного пункту, проходження Turnstile та контролю таймера OTP.

### Підготовка

- Встановіть браузер Playwright (один раз): `npx playwright install chromium`.
- На Windows можна запускати подвійним кліком або з терміналу через `booking-live.cmd` (автоматично виставляє UTF-8 `chcp 65001` і викликає `npm run booking:live`).
- Якщо `mock_site` запущений у Docker (`docker compose up -d`), локальний `booking:live` на Windows напряму підключається до `http://localhost:8787`.

### Введення параметрів і валідація

- Промпт дати показує **актуальну сьогоднішню та завтрашню дату за `Europe/Istanbul`** і приймає `YYYY-MM-DD` або `DD.MM.YYYY`, одиночну дату або діапазон `..`.
- Усі поля перевіряються локально перед запуском пошуку; у разі помилок виводиться повний список причин по кожному полю (`LiveValidationError`):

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

### Життєвий цикл і стани

1. `INITIALIZING` — відображає `mode` (`mock`/`real`), `interval` та `target`.
2. `SEARCHING` / `WAITING_FOR_DATE` / `WAITING_FOR_COOLDOWN` — очікує появи вільного 30-хвилинного слота (повне входження в інтервал).
3. `PREPARING_FORM` — слот знайдено, запускається видимий Chromium і заповнює форму.
4. `AWAITING_CONFIRMATION` — форма заповнена; користувач перевіряє поля, правила (`#inUyari`), митний пункт у модалці `<dialog id="kapiOnay">` і підтверджує надсилання у браузері.
5. `SUBMISSION_PENDING` → `HOLD_ACTIVE` — після `POST ?handler=Baslat` подається звуковий сигнал (`\x07`) і відображається зворотний відлік утримання (`Hold remaining: 05:59`); користувач вводить 6-значний OTP-код у браузері.
6. `VERIFYING_OTP` → `BOOKED` (друкує номер бронювання) або `EXPIRED` / `SLOT_DISAPPEARED` / `CHALLENGE_FAILED` / `UNKNOWN`.

> **Якщо попередня спроба завершилася зі статусом `UNKNOWN`:** при наступному запуску `booking:live` попросить перевірити сторінку «My Bookings» і ввести `VERIFIED`, щоб очистити блокування в `data/request-state.db`.

**Приклад консольного виводу успішної сесії `booking:live`:**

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

**Відповідні записи в `logs/monitor.log`:**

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

Старіший режим безпечної підготовки форми без надсилання запитів бронювання: блокує всі не-`GET`/`HEAD` запити у браузері та підтримує збереження/завантаження зашифрованого профілю (`AES-256-GCM` + `scrypt`) у `data/booking/`:

```sh
npm run booking
npm run booking -- --load "data/booking/<file>.json.enc"
```

> **Примітка:** після переходу реального сайту на підтвердження через WhatsApp основним інструментом для роботи з формою, Turnstile і OTP є `npm run booking:live`.

---

## `npm run metrics`

Читає `logs/metrics.jsonl` (NDJSON) і будує зведені таблиці таймерів (`count`, `min`, `mean`, `p50`, `p95`, `p99`, `max` у мілісекундах) та лічильників сесії. Команда не бере `collector-lock.db` і може виконуватися паралельно з запущеним ботом.

### Аргументи

```text
Usage: npm run metrics -- [path] [--last] [--mode mock|real] [--since 1h|24h]
```

- `[path]` — шлях до файлу метрик (типово `logs/metrics.jsonl`).
- `--last` — показати лише останню сесію (`session`), що відповідає іншим фільтрам.
- `--mode mock|real` — фільтр за режимом (`IS_REAL=false` або `IS_REAL=true`).
- `--since <N><s|m|h|d>` — фільтр за часом, наприклад `--since 30m`, `--since 1h`, `--since 24h`, `--since 7d`.
- `--help` / `-h` — показати довідку.

**Приклад виводу `npm run metrics -- --last`:**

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

Очищає збережену паузу (`tir_pause`) у `data/request-state.db`.

```text
Saved monitoring pause cleared.
```
Якщо активної паузи немає:
```text
No active pause or suspension found.
```
