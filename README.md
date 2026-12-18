# TirParklariMonitor

Система моніторингу доступних слотів в'їзду на TIR-паркінг **Hamzabeyli** (`tirparklari.com.tr`) із Telegram-ботом, консольною утилітою, Live-режимом автоматизованої підготовки бронювання у Playwright та локальним Mock-стендом із адмін-панеллю, Proxy і Cloudflare Turnstile.

## Документація модулів

| Модуль | Документація | Призначення |
|---|---|---|
| **Telegram-бот** | [`tg_bot/README.md`](./tg_bot/README.md) | Налаштування токена, сценарії відстежень, черга сповіщень, SQLite та місця під скріншоти |
| **CLI-утиліти** | [`cli/README.md`](./cli/README.md) | Усі термінальні команди (`once`, `start`, `watch:period`, `booking:live`, `booking`, `metrics`, `monitoring:resume`) з прикладами виводу й логів |
| **Mock-сайт** | [`mock_site/README.md`](./mock_site/README.md) | Локальна копія Hamzabeyli, 6 вкладок `/admin`, Proxy реальних даних, спалах слота, симулятор збоїв, 5 режимів Turnstile та місця під скріншоти |

---

## Архітектура проєкту

```text
TirParklariMonitor/
├── src/                      # Спільне ядро моніторингу, конфігурації, логів і метрик
│   ├── config.ts             # Єдина конфігурація (.env, IS_REAL, getTargetBaseUrl())
│   ├── core.ts               # Дати у Europe/Istanbul, 4-денне вікно, порівняння станів
│   ├── http.ts               # HTTP-клієнт API доступності, класифікація помилок, ECONNREFUSED-підказка
│   ├── logger.ts             # Єдиний логер із ротацією за датою (+03:00), редагуванням секретів і err.cause
│   ├── metrics.ts            # Запис таймерів і лічильників у logs/metrics.jsonl (NDJSON)
│   ├── model.ts              # Zod-схема відповіді API та класифікація слотів (AVAILABLE / OCCUPIED / UNKNOWN)
│   ├── poll-config.ts        # Параметри інтервалів, таймаутів і затримок запитів
│   ├── request-coordinator.ts# Єдина черга запитів, кеш, дедуплікація та фіксований повтор
│   ├── request-state.ts      # SQLite-стан запитів (request-state.db) та блокування збирача (collector-lock.db)
│   ├── storage.ts            # Збереження data/state.json та журналу data/available_slots.txt
│   ├── view.ts               # Форматування знімків, періодів та консольного виводу
│   └── booking/              # Допоміжні модулі Playwright для booking:live та booking
├── tg_bot/                   # Telegram-бот (grammY + SQLite)
├── cli/                      # Точки входу термінальних команд
├── mock_site/                # Локальний Mock-сервер Hamzabeyli + адмін-панель /admin
│   └── public/               # Статичні HTML/CSS/JS інтерфейси (/randevu/al та /admin)
├── tests/                    # Автотести Vitest (юніт, інтеграційні та Live Mock E2E)
├── .github/workflows/ci.yml  # GitHub Actions CI (typecheck, тести, Docker Compose config, docker build)
├── Dockerfile                # Образ Node 22 LTS slim для mock-site, tg-bot та cli
├── docker-compose.yml        # Оркестрація mock-site, tg-bot і профільного cli
├── booking-live.cmd          # Швидкий запуск booking:live на Windows із UTF-8 (chcp 65001)
├── .env.example              # Шаблон єдиної конфігурації
├── data/                     # Runtime-бази SQLite, state.json, історія слотів (у .gitignore)
└── logs/                     # monitor.log, users.log, metrics.jsonl (у .gitignore)
```

> **Мова інтерфейсів і логів:** інтерфейс Telegram-бота та веб-інтерфейс Mock-сайту й `/admin` виконані українською мовою. Усі термінальні команди, консольний вивід і файлові логи (`logs/monitor.log`, `logs/users.log`) працюють англійською мовою з ASCII-одиницями (`ms`, `s`, `m`) для коректної роботи в Windows PowerShell і CMD без проблем із кодуванням.

---

## Швидкий старт (локально)

### Вимоги

- **Node.js:** `^22.15.0 || ^24.0.0 || >=26.0.0` (рекомендовано Node.js 22 LTS) та `npm`.
- **Playwright Chromium** (потрібен лише для `booking:live` і `booking`): `npx playwright install chromium`.

### Встановлення

У **CMD**:

```cmd
npm ci
copy .env.example .env
```

У **PowerShell**:

```powershell
npm ci
Copy-Item .env.example .env
```

Відредагуйте `.env` у UTF-8 (зокрема задайте `IS_REAL=false` для роботи з локальним Mock-сайтом або `IS_REAL=true` для реального `tirparklari.com.tr`, а також `TELEGRAM_BOT_TOKEN` для бота).

### Доступні команди (`package.json`)

| Команда | Призначення | Детальніше |
|---|---|---|
| `npm run once` | Одноразова перевірка всіх днів 4-денного вікна | [`cli/README.md`](./cli/README.md#npm-run-once) |
| `npm start` | Безперервний консольний моніторинг усіх днів | [`cli/README.md`](./cli/README.md#npm-start) |
| `npm run watch:period` | Інтерактивний моніторинг обраної дати й періоду | [`cli/README.md`](./cli/README.md#npm-run-watchperiod) |
| `npm run bot` | Запуск Telegram-бота та спільного фонового монітора | [`tg_bot/README.md`](./tg_bot/README.md) |
| `npm run mock:site` | Запуск локального Mock-сайту Hamzabeyli та `/admin` | [`mock_site/README.md`](./mock_site/README.md) |
| `npm run booking:live` | Live-режим пошуку слота й супроводу бронювання у Chromium (також `booking-live.cmd`) | [`cli/README.md`](./cli/README.md#npm-run-bookinglive--booking-livecmd) |
| `npm run booking` | Застарілий безпечний режим підготовки форми без надсилання POST/OTP | [`cli/README.md`](./cli/README.md#npm-run-booking) |
| `npm run metrics` | Звіт по таймерах і лічильниках із `logs/metrics.jsonl` | [`cli/README.md`](./cli/README.md#npm-run-metrics) |
| `npm run monitoring:resume` | Очищення збереженої паузи моніторингу в `data/request-state.db` | [`cli/README.md`](./cli/README.md#npm-run-monitoringresume) |
| `npm run build` | Перевірка типів TypeScript (`tsc --noEmit`) | — |
| `npm test` | Запуск усіх тестів Vitest | — |

---

## Запуск у Docker (`docker-compose.yml`)

У `docker-compose.yml` налаштовані три сервіси:

| Сервіс | Режим роботи | Особливості |
|---|---|---|
| **`mock-site`** | Постійний (`docker compose up -d`) | Прокидає порт `${MOCK_PORT:-8787}:${MOCK_PORT:-8787}` на хост, слухає `MOCK_HOST=0.0.0.0`, має healthcheck на `GET /api/v1/mock/runtime`. |
| **`tg-bot`** | Постійний (`docker compose up -d`) | Стартує після готовності `mock-site` (`condition: service_healthy`). Усередині Docker-мережі отримує `MOCK_BASE_URL=http://mock-site:${MOCK_PORT:-8787}`. При `IS_REAL=true` звертається напряму до `REAL_BASE_URL`. |
| **`cli`** | Разовий (`profiles: ["cli"]`) | Запускається лише за вимогою через `docker compose run --rm cli ...` для не-GUI команд (`once`, `start`, `watch:period`, `metrics`). |

Усі три сервіси монтують спільні томи `./data:/app/data` та `./logs:/app/logs` і читають `.env` (необов'язковий).

> **Примітка про `collector-lock.db`:** коли `IS_REAL=true`, одночасний запуск двох збирачів у тій самій папці `data/` блокується через `data/collector-lock.db`. При `IS_REAL=false` (робота з локальним Mock-сайтом) паралельні процеси дозволені, щоб `tg-bot` і разові CLI-команди не конфліктували. Команда `npm run metrics` лише читає `logs/metrics.jsonl` і не використовує `collector-lock.db`.

> **Чому `booking:live` запускається локально на Windows:** команда відкриває видиме вікно Chromium (`headless: false`) для перевірки форми, проходження Turnstile, введення OTP та системного звукового сигналу (`\x07`). У `Dockerfile` задано `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`, щоб не обтяжувати серверний образ. Локальний `npm run booking:live` (або `booking-live.cmd`) на Windows напряму звертається до `http://localhost:8787`, який обслуговує контейнер `mock-site`.

Основні команди Docker Compose:

```sh
# Запустити mock-site і tg-bot у фоні
docker compose up -d

# Переглянути логи бота або mock-сайту
docker compose logs -f tg-bot
docker compose logs -f mock-site

# Виконати разову перевірку або переглянути звіт метрик через профіль cli
docker compose run --rm cli npm run once
docker compose run --rm cli npm run metrics -- --last

# Зупинити контейнери
docker compose down
```

---

## Конфігурація (`.env` та `IS_REAL`)

Усі модулі (`src/`, `tg_bot/`, `cli/`, `mock_site/`) читають налаштування через єдиний `src/config.ts` із кореневого `.env`.

Ключовий перемикач — **`IS_REAL`**:
- **`IS_REAL=true`** — цільовою адресою (`getTargetBaseUrl()`) є `REAL_BASE_URL` (типово `https://tirparklari.com.tr`).
- **`IS_REAL=false`** — цільовою адресою є `MOCK_BASE_URL` (типово `http://localhost:8787`; якщо `MOCK_BASE_URL` не задано, формується `http://${MOCK_HOST}:${MOCK_PORT}`).

| Змінна | Типове значення | Допустимі межі / примітка | Призначення |
|---|---|---|---|
| `IS_REAL` | `true` | `true` / `false` (`1` / `0`) | Перемикач між реальним сайтом і локальним `mock_site` |
| `REAL_BASE_URL` | `https://tirparklari.com.tr` | URL (`http` або `https`) | Базова адреса реального сайту TirParklari |
| `MOCK_BASE_URL` | `http://localhost:8787` | URL (`http` або `https`) | Базова адреса Mock-сайту при `IS_REAL=false` |
| `MOCK_HOST` | `localhost` | непорожній рядок | Хост, на якому слухає `mock_site/server.ts` (у Docker перевизначається на `0.0.0.0`) |
| `MOCK_PORT` | `8787` | `1..65535` | Порт Mock-сайту |
| `PARK` | `hamzabeyli` | `hamzabeyli` | Підтримуваний TIR-паркінг |
| `POLL_INTERVAL_SECONDS` | `60` | `1..86400` | Інтервал опитування дат у загальному моніторингу |
| `PERIOD_POLL_INTERVAL_SECONDS` | `10` | `1..86400` | Інтервал опитування для відстежень періодів (`watch:period` і Telegram) |
| `REQUEST_TIMEOUT_SECONDS` | `10` | `1..300` | Таймаут HTTP-запитів (включно з Proxy у `mock_site`) |
| `REQUEST_DELAY_MS` | `1000` (real) / `0` (mock) | `0..60000` | Мінімальна пауза між послідовними HTTP GET у `RequestCoordinator` |
| `FALLBACK_DAYS` | `4` | `1..366` | Кількість днів у вікні від поточної дати в `Europe/Istanbul` |
| `RESPECT_RETRY_AFTER` | `false` | `true` / `false` (`1` / `0`) | Враховувати серверний заголовок `Retry-After` при HTTP 429 |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` | Рівень деталізації файлових логів |
| `LOG_RETENTION_DAYS` | `30` | `1..3650` | Кількість днів зберігання ротованих логів і метрик |
| `VERBOSE` | `false` | `true` / `false` (`1` / `0`) | У `cli` дублює логи у консоль; у `src/` додаткова діагностика |
| `LOCAL_SOUND` | `false` | `true` / `false` (`1` / `0`) | Подає термінальний сигнал (`\x07`) при появі/збільшенні вільних місць |
| `TELEGRAM_ENABLED` | `true` | `true` / `false` (`1` / `0`) | Дозвіл запуску `npm run bot` |
| `TELEGRAM_BOT_TOKEN` | *(порожньо)* | токен від `@BotFather` | Потрібен лише для `npm run bot` (автоматично маскується в логах) |
| `DATABASE_PATH` | `./data/monitor.db` | непорожній шлях | Шлях до SQLite-бази Telegram-бота |
| `DEFAULT_URGENT_NOTIFICATIONS` | `false` | `true` / `false` (`1` / `0`) | Початковий стан гучних сповіщень для нових періодів у боті |
| `TURNSTILE_SITE_KEY` | *(порожньо)* | Site Key Cloudflare | Власний Site Key для режиму `custom` у `mock_site` |
| `TURNSTILE_SECRET_KEY` | *(порожньо)* | Secret Key Cloudflare | Власний Secret Key для `custom` у `mock_site` (автоматично маскується в логах) |
| `MOCK_DEFAULT_HOLD_SECONDS` | `360` | `1..86400` | Тривалість утримання слота (OTP-таймер) у `mock_site` |
| `MOCK_DEFAULT_OTP` | `123456` | `4..8` цифр | Фіксований OTP-код у `mock_site` |

---

## Правила моніторингу, таймінги та TLS

- **4-денне вікно:** сайт показує поточну дату в Туреччині (`Europe/Istanbul`) та 3 наступні дні (`FALLBACK_DAYS=4`). Інтервали, що вже почалися за турецьким часом, ігноруються.
- **Класифікація слотів (`src/model.ts`):**
  - `AVAILABLE`: `kalan > 0 && acik === true && kapali === false`
  - `OCCUPIED`: `kalan === 0 && acik === false && kapali === false`
  - `UNKNOWN`: будь-яка інша комбінація, суперечливі денні підсумки (`gunAlinabilir`, `gunKalan`, `gunKapasite`) або пропуски у 30-хвилинній сітці. Невідомий стан чи помилка API не вважаються зникненням місць.
- **Таймінги та повтори (`src/request-coordinator.ts`):**
  - Перший запит при старті виконується **миттєво** — збережені старі паузи не блокують запуск, а завислий прапор `in_flight` у `request-state.db` автоматично скидається із записом `[WARN]`.
  - При мережевих помилках чи HTTP 429/5xx наступна спроба планується через штатний інтервал (`interval` або `periodInterval`, наприклад `10 s` / `60 s`) без експоненційного backoff. Якщо задано `RESPECT_RETRY_AFTER=true`, довший заголовок `Retry-After` має пріоритет.
- **TLS і системні сертифікати:** усі мережеві npm-скрипти (`start`, `once`, `watch:period`, `bot`, `booking`, `booking:live`, `mock:site`) запускаються з прапором Node.js `--use-system-ca`, що забезпечує коректну перевірку сертифікатів через системне сховище (зокрема для Proxy в `mock_site` на Windows). Додатково підтримується змінна середовища `NODE_EXTRA_CA_CERTS`. При помилках у `fetch()` логер розгортає весь ланцюжок `err.cause` (код + повідомлення).

---

## Логи та метрики

> Оскільки папка `logs/` додана до `.gitignore`, її файли не зберігаються в Git — нижче задокументовано актуальний формат і реальні приклади записів.

### Файли логів (`logs/monitor.log` та `logs/users.log`)

- **Формат рядка:** `[YYYY-MM-DD HH:mm:ss +03:00] [LEVEL] [component] message`
- **Компоненти (`LogComponent`):** `app`, `http`, `monitor`, `tg_bot`, `live`, `browser`, `turnstile`, `mock`.
- **Ротація та очищення:** при переході доби за `Europe/Istanbul` поточний файл перейменовується в `monitor.YYYY-MM-DD.log` або `users.YYYY-MM-DD.log` і автоматично видаляється після `LOG_RETENTION_DAYS` днів.
- **Безпека:** `TELEGRAM_BOT_TOKEN` і `TURNSTILE_SECRET_KEY` автоматично замінюються на `[REDACTED]` / `[REDACTED_TOKEN]`.
- **Консоль `mock:site`:** у терміналі Mock-сайт виводить лише `WARN` та `ERROR`, тоді як у `logs/monitor.log` записує події відповідно до `LOG_LEVEL`.
- **Підказка для `IS_REAL=false`:** якщо локальний `mock_site` не запущено, `src/http.ts` додає підказку `Start it with "npm run mock:site" or "docker compose up -d"`.

**Приклад записів `logs/monitor.log`:**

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

**Приклад записів `logs/users.log`:**

```text
[2026-12-18 11:05:01 +03:00] [INFO] [tg_bot] user=1 action=registered
[2026-12-18 11:05:02 +03:00] [INFO] [tg_bot] user=1 action=start
[2026-12-18 11:05:08 +03:00] [INFO] [tg_bot] user=1 action=check
[2026-12-18 11:05:19 +03:00] [INFO] [tg_bot] user=1 tracking=21 action=tracking_created type=PERIOD
[2026-12-18 11:05:20 +03:00] [INFO] [tg_bot] user=1 tracking=21 action=notification_attempt kind=INITIAL
[2026-12-18 11:05:20 +03:00] [INFO] [tg_bot] user=1 tracking=21 action=notification_sent kind=INITIAL
[2026-12-18 11:06:10 +03:00] [INFO] [tg_bot] user=1 tracking=21 action=tracking_deleted
```

### Метрики (`logs/metrics.jsonl` та `npm run metrics`)

Усі таймери (у мілісекундах) і лічильники записуються у форматі NDJSON до `logs/metrics.jsonl`. Кожен рядок містить поля: `ts` (ISO `+03:00`), `session` (наприклад `s_533c`), `mode` (`mock` | `real`), `type` (`timing` | `counter`), `name`, `value` та опціональний `tags`.

- **Основні таймери (`timing`):** `poll_interval_actual_ms`, `poll_drift_ms`, `scheduler_wait_ms`, `request_queue_wait_ms`, `availability_request_ms`, `response_validation_ms`, `candidate_selection_ms`, `event_processing_ms`, `telegram_queue_wait_ms`, `telegram_send_ms`, `detection_to_telegram_sent_ms`, `browser_startup_ms`, `context_creation_ms`, `page_navigation_ms`, `date_selection_ms`, `slot_selection_ms`, `form_fill_ms`, `form_validation_ms`, `detection_to_form_ready_ms`, `turnstile_ready_ms`, `baslat_request_ms`, `otp_verify_ms`, `booking_attempt_total_ms`, `local_notification_ms`.
- **Лічильники (`counter`):** `http_requests_total`, `slots_detected_total`, `booking_attempts_total`, `turnstile_events_total`, `telegram_deliveries_total`.

**Приклад рядків `logs/metrics.jsonl`:**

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

## Локальні файли стану (`data/`)

Усі файли стану виключені з Git (`.gitignore`):

- `data/state.json` — останні підтверджені стани слотів для CLI-монітора.
- `data/available_slots.txt` — хронологічний журнал появ та збільшень кількості місць (`AVAILABLE_NEW`, `AVAILABLE_RETURNED`, `AVAILABLE_INCREASE`).
- `data/request-state.db` — SQLite-сховище останніх знімків, пауз координатора та стану спроб `booking:live`.
- `data/collector-lock.db` — міжпроцесне блокування збирача (при `IS_REAL=true`).
- `data/monitor.db` — SQLite-база Telegram-бота (користувачі, відстеження, черга доставки).
- `data/booking/` — зашифровані завдання `npm run booking` (`AES-256-GCM`).

---

## CI (`.github/workflows/ci.yml`)

На кожен `push` у `main` і `pull_request` у `main` автоматично виконуються:
1. `npm ci`
2. `npx playwright install --with-deps chromium`
3. `npm run build` (`tsc --noEmit`)
4. `npm test` (`vitest run`)
5. `docker compose config -q`
6. `docker build -t tirparklari-monitor:ci .`
