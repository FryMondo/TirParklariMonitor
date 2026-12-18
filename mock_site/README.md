# Mock-сайт Hamzabeyli (`mock_site/`)

[← Кореневий README](../README.md) · [Telegram-бот](../tg_bot/README.md) · [CLI-утиліти](../cli/README.md)

Локальний DOM- і API-сумісний стенд сторінки бронювання `https://tirparklari.com.tr/randevu/al?park=hamzabeyli&lang=uk`. Створений для безпечної розробки, налагодження та E2E-тестування `tg_bot/`, `cli/` і `booking:live` без навантаження на реальний сайт і без створення реальних записів.

---

## Склад модуля

| Файл | Призначення |
|---|---|
| `mock_site/server.ts` | HTTP-сервер (`node:http`), роздача статики, публічні маршрути бронювання, `/admin/api/*` та інжекція збоїв |
| `mock_site/state.ts` | Модель стану: фіксоване 4-денне вікно (`Europe/Istanbul`), 48 слотів/день, спалахи, валідація, утримання (`hold`), OTP і підтверджені бронювання |
| `mock_site/proxy.ts` | `RealDataProxy` — кешований клієнт реальних даних `tirparklari.com.tr` (кеш `10–300 s`, знімок у Mock, повний `err.cause`) |
| `mock_site/turnstile.ts` | `TurnstileService` — 5 режимів Cloudflare Turnstile і серверна перевірка `siteverify` (`action="baslat"`) |
| `mock_site/public/index.html` | Головна сторінка бронювання (`/randevu/al?park=hamzabeyli&lang=uk`) |
| `mock_site/public/admin.html` | Повноекранна адмін-панель (`/admin`) із 6 вкладками |
| `mock_site/public/randevu.js` | Логіка форми бронювання, CSRF, Turnstile-віджет, `<dialog id="kapiOnay">`, OTP-таймер |
| `mock_site/public/admin.js` | Інтерактивний UI 6 вкладок `/admin` із синхронізацією вкладок через `BroadcastChannel('tirparklari-mock-admin')` |
| `mock_site/public/site.css` | Спільні стилі сторінки бронювання та адмін-панелі |

---

## Запуск і адреси

### Локально

```sh
npm run mock:site
```

Скрипт запускається з прапором Node.js `--use-system-ca` (щоб `RealDataProxy` коректно проходив TLS до `https://tirparklari.com.tr` на Windows).

> **Консоль vs файл логів:** у терміналі `mock:site` виводить **лише `WARN` та `ERROR`** (без спаму `INFO`-подій), а в `logs/monitor.log` записує всі події згідно з `LOG_LEVEL`.

### У Docker

```sh
docker compose up -d
```

### Адреси

- **Сторінка запису:** `http://localhost:8787/randevu/al?park=hamzabeyli&lang=uk` (`/` редиректить сюди)
- **Адмін-панель:** `http://localhost:8787/admin`
- **Runtime-статус (healthcheck):** `http://localhost:8787/api/v1/mock/runtime`
- **Сторінка перевантаження:** `http://localhost:8787/randevu/yogun`

Щоб `tg_bot/`, `cli/` і `booking:live` працювали проти Mock-сайту, задайте у `.env`:

```env
IS_REAL=false
MOCK_BASE_URL=http://localhost:8787
```

---

## Головна сторінка бронювання (`/randevu/al`)

Сторінка відтворює 3-кроковий процес бронювання:
1. **Дата і час** — вибір однієї з 4 вкладок дат (`#gunSekmeleri`) та 30-хвилинного слота (`#slotIzgara`, інтервали з довгим тире `–`).
2. **Дані ТЗ і підтвердження** — заповнення полів тягача, причепа, вантажу, типу документа (`T1` / `ATA`), MRN, категорії, громадянства, країни та номера телефону (канал підтвердження — лише **WhatsApp**).
3. **OTP та результат** — після натискання **«Надіслати код у WhatsApp»** відкривається модальне вікно `<dialog id="kapiOnay">` для підтвердження митного пункту **Hamzabeyli**, далі `POST /randevu/al?handler=Baslat`, екран введення 6-значного коду (`#viewOtp` із таймером `#otpKalan`) та підтвердження (`#viewDone`).

Особливості інтерфейсу після QA-оновлення (Етап 6.5):
- Заголовок **Tır Parkları** є посиланням на головну сторінку `/randevu/al?park=hamzabeyli&lang=uk`; у шапці є пряме посилання **`/admin ↗`**.
- Чекбокс **`#inUyari`** («Прочитав(ла) і погоджуюся з правилами.») перевіряється **завжди**, навіть коли в адмін-панелі увімкнено спрощений режим валідації.

---

## 6 вкладок адмін-панелі (`/admin`)

Усі зміни в `/admin` застосовуються на льоту без перезапуску `mock_site`, `tg_bot` або `cli`, а відкриті вкладки `/randevu/al` синхронізуються через `BroadcastChannel`.

### 1. Джерело даних і Proxy
- Перемикач **`Mock-дані`** ↔ **`Реальні дані (Proxy)`**.
- **Інтервал Proxy (`10–300` с):** кешує відповіді `GET /api/v1/randevu/musaitlik/hamzabeyli` з `tirparklari.com.tr` (з дедуплікацією паралельних запитів).
- Відображає час останнього запиту, HTTP-статус або детальну причину помилки з розгорнутим ланцюжком `err.cause`.
- Кнопка **«Зробити знімок реальних даних у Mock»** (`POST /admin/api/proxy/snapshot`) копіює поточну реальну доступність у локальний Mock-стан для подальшого редагування.
- У режимі Proxy активні локальні утримання (`external: true`) накладаються поверх реальних слотів, не відправляючи нічого на реальний сайт.

### 2. Керування днями та слотами
- Вибір дня з фіксованого 4-денного вікна за турецьким часом (`Europe/Istanbul`).
- **Пресети дня:** «Зайняти весь день (0)», «Відкрити 3 випадкові», «Скинути день».
- **«Спалах слота на N секунд»:** три підписані поля — `Час / інтервал`, `Тривалість (с)` (`1–600`), `Кількість місць` (`1–10`). Автоматично відкриває слот на заданий час і повертає попередній стан після таймера (ідеально для тестування миттєвої реакції бота, CLI та сценарію `SLOT_DISAPPEARED` у `booking:live`).
- **Клік-редагування сітки:** лівий клік циклічно змінює місця `0 → 2 → 5 → 0`; `Shift+клік` або ПКМ миттєво ставить `0`.
- **Минулі слоти:** слоти, час яких уже минув за турецьким часом, мають підпис **«Час минув»** і стан `disabled` (сервер також відхиляє їхню зміну з HTTP `409 slot_expired`).

### 3. Валідація, утримання та OTP
- **Валідація форми:** `Валідація: Увімкнено` (strict — перевірка формату полів і `libphonenumber-js` на фронтенді й бекенді) ↔ `Спрощено (без перевірок)` (relaxed — дозволяє швидкі ручні тести без заповнення всіх полів; `#inUyari` залишається обов'язковим).
- **Утримання (`holdSeconds`):** тривалість життя OTP-сесії (`5–86400` с, типово `MOCK_DEFAULT_HOLD_SECONDS=360`).
- **OTP-режим:** `Фіксований` (використовує `MOCK_DEFAULT_OTP`, типово `123456`) або `Випадковий (6 цифр)` — актуальний код для активного утримання завжди видно на вкладці 6.

### 4. Cloudflare Turnstile
Підтримує **5 режимів** перевірки (`mock_site/turnstile.ts`) із серверним викликом `https://challenges.cloudflare.com/turnstile/v0/siteverify` та перевіркою `action="baslat"`:

| Режим | Site Key | Secret Key | Поведінка |
|---|---|---|---|
| `off` | *(немає)* | *(немає)* | Локальна заглушка: клієнт генерує локальний токен, `siteverify` пропускає мережу й повертає успіх |
| `test_pass` | `1x00000000000000000000AA` | `1x0000000000000000000000000000000AA` | Офіційні тестові ключі Cloudflare: завжди успішно |
| `test_block` | `2x00000000000000000000AB` | `2x0000000000000000000000000000000AA` | Офіційні тестові ключі Cloudflare: завжди відмова (`CHALLENGE_FAILED`) |
| `test_interactive` | `3x00000000000000000000FF` | `1x0000000000000000000000000000000AA` | Офіційні тестові ключі Cloudflare: вимагає інтерактивного кліку в браузері |
| `custom` | `TURNSTILE_SITE_KEY` із `.env` | `TURNSTILE_SECRET_KEY` із `.env` | Справжні ключі Cloudflare для домену `localhost` |

На вкладці також відображається картка останньої перевірки `siteverify` (`SUCCESS`/`FAILED`, режим, тривалість у мс, `error-codes`, `action`, `hostname`, `challenge_ts`).

### 5. Симулятор збоїв (Fault Injection)
Керує відповідями `GET /api/v1/randevu/musaitlik/hamzabeyli` для перевірки стійкості бота, CLI й `booking:live`:
- `none` — нормальна відповідь `HTTP 200` (JSON).
- `http_429` — `HTTP 429` із заголовком `Retry-After: 10`.
- `http_503` — `HTTP 503` (`service_unavailable`).
- `html_response` — `HTTP 200` із `text/html` сторінкою замість JSON.
- `delay` — штучна затримка відповіді (`0–30000` мс).

### 6. Активні утримання (Hold) та бронювання
- Таблиця активних утримань: дата/слот, тягач, **OTP-код**, залишок секунд, кнопка **«Скинути»** (`DELETE /admin/api/holds/:otpId`).
- Таблиця підтверджених бронювань: номер запису (`HB-...`), дата/слот, тягач/причеп, маскований телефон, кнопка **«Очистити»** (`DELETE /admin/api/bookings`).

---

## Довідник HTTP API

### Публічні маршрути Mock-сайту

- `GET /randevu/al?park=hamzabeyli&lang=uk` — HTML-сторінка бронювання з CSRF-токеном.
- `GET /api/v1/randevu/musaitlik/hamzabeyli?gun=YYYY-MM-DD` — JSON доступності (або симульований збій).
- `GET /api/v1/mock/runtime` — поточний runtime-конфіг (`validationEnabled`, `otpMode`, `dataSource`, `turnstile`).
- `POST /randevu/al?handler=Oturum` — перевірка сесії (потрібен заголовок `RequestVerificationToken`).
- `POST /randevu/al?handler=Baslat` — створення утримання (потрібні `RequestVerificationToken` і `x-turnstile`).
- `POST /randevu/al?handler=Dogrula` — перевірка OTP і підтвердження бронювання.
- `POST /randevu/al?handler=TekrarGonder` — повторне надсилання OTP із cooldown.

### Адмін API (`/admin/api/*`)

- `GET /admin/api/state` — повний знімок стану адмін-панелі.
- `PATCH /admin/api/config` — оновлення `dataSource`, `proxyIntervalSec`, `validationEnabled`, `holdSeconds`, `otpMode`, `fixedOtp`, `turnstileMode`, `faultMode`, `faultDelayMs`, `resendCooldownSeconds`.
- `POST /admin/api/slot` — точкове оновлення слота (`date`, `baslangicDakika`, `kalan`, `acik`, `kapali`).
- `POST /admin/api/day/preset` — застосування пресета (`fill_all`, `random_open`, `reset`, `flash_slot`).
- `POST /admin/api/proxy/snapshot` — збереження знімка реальних даних у Mock.
- `DELETE /admin/api/holds/:otpId` — примусове звільнення утримання.
- `DELETE /admin/api/bookings` — очищення списку підтверджених бронювань.

---

## Скріншоти інтерфейсу (місця для додавання)

Рекомендована папка для зображень: `mock_site/screenshots/`. Після додавання файлів розкоментуйте відповідні рядки вставки.

1. **Головна сторінка бронювання (`/randevu/al`)** — `mock_site/screenshots/01-booking-page.png`
   *Що зафіксувати:* 4 вкладки дат, сітка слотів, форма даних ТЗ, чекбокс `#inUyari`, віджет Turnstile та посилання `/admin ↗`.
   <!-- ![Головна сторінка бронювання](./screenshots/01-booking-page.png) -->

2. **Крок підтвердження митного пункту та OTP** — `mock_site/screenshots/02-otp-step.png`
   *Що зафіксувати:* екран введення 6-значного коду `#viewOtp` із таймером зворотного відліку `#otpKalan`.
   <!-- ![Крок OTP на Mock-сайті](./screenshots/02-otp-step.png) -->

3. **Адмін-панель `/admin` — Вкладка 1 (Джерело даних і Proxy)** — `mock_site/screenshots/03-admin-tab-proxy.png`
   *Що зафіксувати:* перемикач `Mock-дані` / `Реальні дані (Proxy)`, інтервал, статус останнього запиту та кнопку знімка.
   <!-- ![Адмін-панель: Джерело даних і Proxy](./screenshots/03-admin-tab-proxy.png) -->

4. **Адмін-панель `/admin` — Вкладка 2 (Керування днями, спалах і сітка слотів)** — `mock_site/screenshots/04-admin-tab-slots.png`
   *Що зафіксувати:* пресети дня, форму «Спалах слота на N секунд» та сітку слотів із заблокованими минулими слотами «Час минув».
   <!-- ![Адмін-панель: Керування днями та слотами](./screenshots/04-admin-tab-slots.png) -->

5. **Адмін-панель `/admin` — Вкладки 4–5 (Turnstile і Симулятор збоїв)** — `mock_site/screenshots/05-admin-turnstile-faults.png`
   *Що зафіксувати:* вибір одного з 5 режимів Turnstile з карткою `siteverify` або налаштування симулятора збоїв.
   <!-- ![Адмін-панель: Turnstile та симулятор збоїв](./screenshots/05-admin-turnstile-faults.png) -->

6. **Адмін-панель `/admin` — Вкладка 6 (Активні утримання та бронювання)** — `mock_site/screenshots/06-admin-tab-holds.png`
   *Що зафіксувати:* таблицю активних утримань із видимим OTP-кодом і таблицю підтверджених бронювань.
   <!-- ![Адмін-панель: Активні утримання та бронювання](./screenshots/06-admin-tab-holds.png) -->
