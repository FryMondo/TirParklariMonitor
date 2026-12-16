# Mock-сайт Hamzabeyli

Локальна копія сторінки бронювання `https://tirparklari.com.tr/randevu/al?park=hamzabeyli&lang=uk` (`MOCK_HOST`/`MOCK_PORT` із єдиного `.env`).

## Запуск

```sh
npm run mock:site
```

Після запуску сторінка доступна за адресою `http://localhost:8787/randevu/al?park=hamzabeyli&lang=uk` (при `IS_REAL=false` її використовують `cli/` та `tg_bot/`).

## Склад модуля (Етап 3)

- `state.ts` — стан 4-денного вікна (`Europe/Istanbul`), 48 слотів на день, активні утримання (hold), OTP та підтверджені бронювання.
- `server.ts` — HTTP-сервер (`node:http`) для статики, `GET /api/v1/randevu/musaitlik/hamzabeyli` і `POST /randevu/al?handler=Oturum|Baslat|Dogrula|TekrarGonder`.
- `public/` — `index.html`, `site.css`, `randevu.js`.
