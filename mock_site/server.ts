import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';
import { validDate } from '../src/core.js';
import { formatIsoIstanbul, Logger } from '../src/logger.js';
import { options } from '../src/booking/live-options.js';
import { dateLabel } from '../src/view.js';
import { MockState, type StartHoldPayload } from './state.js';

export type MockServerOptions = {
  host?: string;
  port?: number;
  state?: MockState;
  logger?: Logger;
  holdSeconds?: number;
  fixedOtp?: string;
  now?: () => Date;
};

export type MockServerHandle = {
  server: Server;
  state: MockState;
  start: () => Promise<string>;
  stop: () => Promise<void>;
  getUrl: () => string;
};

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'public');
const MAX_BODY_BYTES = 64 * 1024;

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res: ServerResponse, status: number, html: string, cacheControl = 'no-store'): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': cacheControl,
  });
  res.end(html);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('PAYLOAD_TOO_LARGE');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('INVALID_JSON_OBJECT');
  }
  return parsed as Record<string, unknown>;
}

function buildSelectOptions(
  list: ReadonlyArray<{ value: string; label: string; dial?: string }>,
  selectedValue?: string,
  extraAttr?: (item: { value: string; label: string; dial?: string }) => string,
): string {
  return list
    .map((item) => {
      const selected = selectedValue === item.value ? ' selected' : '';
      const extra = extraAttr ? extraAttr(item) : '';
      return `<option value="${escapeHtml(item.value)}"${extra}${selected}>${escapeHtml(item.label)}</option>`;
    })
    .join('\n');
}

function buildDateTabs(state: MockState): { html: string; activeTabId: string } {
  const dates = state.getWindowDates();
  const activeTabId = dates[0] ? `gun-${dates[0]}` : 'gun-0';
  const html = dates
    .map((date, idx) => {
      const avail = state.getAvailability(date);
      const label = dateLabel(date);
      const [dayName = date, dateText = date] = label.split(', ');
      const free = avail.gunAlinabilir;
      const badgeClass = free > 0 ? 'gun-bos' : 'gun-bos is-dolu';
      const badgeText = free > 0 ? `${free} місць` : 'Зайнято';
      return `<button type="button" class="gun-sekme" role="tab" id="gun-${escapeHtml(date)}" data-gun="${escapeHtml(date)}" data-etiket="${escapeHtml(label)}" aria-selected="${idx === 0 ? 'true' : 'false'}" aria-controls="slotPanel"><span class="gun-adi">${escapeHtml(dayName)}</span><span class="gun-tarih">${escapeHtml(dateText)}</span><span class="${badgeClass}">${escapeHtml(badgeText)}</span></button>`;
    })
    .join('\n');
  return { html, activeTabId };
}

function renderBookingPage(template: string, state: MockState): string {
  const { html: dateTabs, activeTabId } = buildDateTabs(state);
  const csrfToken = state.issueCsrfToken();
  const belgeOptions = buildSelectOptions(options.inBelgeTuru, undefined, (item) =>
    item.value === '2' ? ' data-mrn="0"' : ' data-mrn="1"',
  );
  const kategoriOptions = buildSelectOptions(options.inKategori);
  const uyrukOptions = buildSelectOptions(options.inUyruk);
  const countryOptions = buildSelectOptions(
    options.inCountry,
    'UA',
    (item) => ` data-dial="${escapeHtml(item.dial ?? '')}"`,
  );

  return template
    .replaceAll('{{CSRF_TOKEN}}', escapeHtml(csrfToken))
    .replaceAll('{{DEFAULT_OTP}}', escapeHtml(state.getConfig().fixedOtp))
    .replaceAll('{{ACTIVE_TAB_ID}}', escapeHtml(activeTabId))
    .replace('{{DATE_TABS}}', dateTabs)
    .replace('{{BELGE_OPTIONS}}', belgeOptions)
    .replace('{{KATEGORI_OPTIONS}}', kategoriOptions)
    .replace('{{UYRUK_OPTIONS}}', uyrukOptions)
    .replace('{{COUNTRY_OPTIONS}}', countryOptions);
}

export function createMockServer(opts: MockServerOptions = {}): MockServerHandle {
  const host = opts.host ?? 'localhost';
  const requestedPort = opts.port ?? 8787;
  const now = opts.now ?? (() => new Date());
  const logger = opts.logger;

  const indexTemplate = readFileSync(join(PUBLIC_DIR, 'index.html'), 'utf8');
  const siteCss = readFileSync(join(PUBLIC_DIR, 'site.css'), 'utf8');
  const randevuJs = readFileSync(join(PUBLIC_DIR, 'randevu.js'), 'utf8');

  let baseUrl = `http://${host}:${requestedPort}`;
  const state =
    opts.state ??
    new MockState({
      now,
      holdSeconds: opts.holdSeconds,
      fixedOtp: opts.fixedOtp,
      baseUrl,
    });

  const server = createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', baseUrl);
    const pathname = url.pathname;

    try {
      if (method === 'GET' && pathname === '/') {
        res.writeHead(302, { Location: '/randevu/al?park=hamzabeyli&lang=uk' });
        res.end();
        return;
      }

      if (method === 'GET' && pathname === '/randevu/al') {
        const html = renderBookingPage(indexTemplate, state);
        sendHtml(res, 200, html);
        return;
      }

      if (method === 'GET' && pathname === '/randevu/yogun') {
        sendHtml(
          res,
          200,
          '<!doctype html><html lang="uk"><head><meta charset="utf-8"><title>Перевантаження</title><link rel="stylesheet" href="/css/site.css"></head><body><main class="wrap"><div class="card"><h1>Сервіс тимчасово перевантажений (HTTP 429)</h1><p>Забагато запитів. Зачекайте трохи та повторіть спробу.</p><p><a href="/randevu/al?park=hamzabeyli&amp;lang=uk">Повернутися до форми запису</a></p></div></main></body></html>',
        );
        return;
      }

      if (method === 'GET' && pathname === '/css/site.css') {
        res.writeHead(200, {
          'Content-Type': 'text/css; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(siteCss);
        return;
      }

      if (method === 'GET' && pathname === '/js/randevu.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(randevuJs);
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/randevu/musaitlik/hamzabeyli') {
        const gun = url.searchParams.get('gun') ?? '';
        if (!validDate(gun)) {
          sendJson(res, 400, {
            ok: false,
            hata: 'invalid_date',
            ayrinti: 'Очікується коректна дата YYYY-MM-DD у параметрі gun.',
            sunucuZamani: formatIsoIstanbul(now()),
          });
          return;
        }
        const availability = state.getAvailability(gun);
        logger?.debug('mock', `GET availability ${gun}: free=${availability.gunAlinabilir}`);
        sendJson(res, 200, availability);
        return;
      }

      if (method === 'POST' && pathname === '/randevu/al') {
        const csrfHeader = req.headers['requestverificationtoken'];
        const csrfToken = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
        if (!state.verifyCsrfToken(csrfToken)) {
          sendJson(res, 403, {
            ok: false,
            hata: 'csrf_invalid',
            ayrinti: 'Недійсний або відсутній CSRF-токен.',
            sunucuZamani: formatIsoIstanbul(now()),
          });
          return;
        }

        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const msg = err instanceof Error ? err.message : '';
          sendJson(res, msg === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
            ok: false,
            hata: 'invalid_json',
            ayrinti: 'Некоректне JSON-тіло запиту.',
            sunucuZamani: formatIsoIstanbul(now()),
          });
          return;
        }

        const handler = url.searchParams.get('handler') ?? '';
        if (handler === 'Oturum') {
          sendJson(res, 200, {
            ok: true,
            sunucuZamani: formatIsoIstanbul(now()),
          });
          return;
        }

        if (handler === 'Baslat') {
          const turnstileHeader = req.headers['x-turnstile'];
          const turnstileToken = (Array.isArray(turnstileHeader) ? turnstileHeader[0] : turnstileHeader)?.trim() ?? '';
          if (!turnstileToken) {
            sendJson(res, 400, {
              ok: false,
              hata: 'captcha_failed',
              ayrinti: 'Відсутній токен Turnstile (X-Turnstile).',
              sunucuZamani: formatIsoIstanbul(now()),
            });
            return;
          }
          const result = state.startHold(body as StartHoldPayload);
          if (!result.ok) {
            logger?.warn('mock', `POST Baslat rejected: ${result.hata}`);
            sendJson(res, result.status, result);
            return;
          }
          logger?.info('mock', `POST Baslat hold created: otpId=${result.otpId}, hold=${result.tutmaKalanSaniye}s`);
          sendJson(res, 200, result);
          return;
        }

        if (handler === 'Dogrula') {
          const otpId = typeof body.otpId === 'string' ? body.otpId : '';
          const kod = typeof body.kod === 'string' ? body.kod : '';
          const result = state.verifyOtp(otpId, kod);
          if (!result.ok) {
            logger?.warn('mock', `POST Dogrula failed: otpId=${otpId}, hata=${result.hata}`);
            sendJson(res, result.status, result);
            return;
          }
          logger?.info('mock', `POST Dogrula confirmed: kod=${result.randevu.kod}, date=${result.randevu.tarih} ${result.randevu.saat}`);
          sendJson(res, 200, result);
          return;
        }

        if (handler === 'TekrarGonder') {
          const otpId = typeof body.otpId === 'string' ? body.otpId : '';
          const result = state.resendOtp(otpId);
          if (!result.ok) {
            sendJson(res, result.status, result);
            return;
          }
          logger?.info('mock', `POST TekrarGonder: otpId=${otpId}`);
          sendJson(res, 200, result);
          return;
        }

        sendJson(res, 400, {
          ok: false,
          hata: 'unknown_handler',
          ayrinti: `Невідомий обробник: ${handler}`,
          sunucuZamani: formatIsoIstanbul(now()),
        });
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, hata: 'not_found', sunucuZamani: formatIsoIstanbul(now()) });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (err) {
      logger?.error('mock', `Internal error on ${method} ${pathname}: ${String(err)}`);
      sendJson(res, 500, {
        ok: false,
        hata: 'internal_error',
        ayrinti: 'Внутрішня помилка mock-сервера.',
        sunucuZamani: formatIsoIstanbul(now()),
      });
    }
  });

  const getUrl = () => baseUrl;

  const start = () =>
    new Promise<string>((resolveStart, rejectStart) => {
      server.once('error', rejectStart);
      server.listen(requestedPort, host, () => {
        server.off('error', rejectStart);
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
        baseUrl = `http://${host}:${actualPort}`;
        resolveStart(baseUrl);
      });
    });

  const stop = () =>
    new Promise<void>((resolveStop, rejectStop) => {
      if (!server.listening) {
        resolveStop();
        return;
      }
      server.close((err) => {
        if (err) rejectStop(err);
        else resolveStop();
      });
    });

  return { server, state, start, stop, getUrl };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const cfg = loadConfig();
  const logger = new Logger({
    dir: 'logs',
    level: cfg.logLevel,
    echoToConsole: true,
  });
  const handle = createMockServer({
    host: cfg.mockHost,
    port: cfg.mockPort,
    holdSeconds: cfg.mockDefaultHoldSeconds,
    fixedOtp: cfg.mockDefaultOtp,
    logger,
  });

  const shutdown = async () => {
    logger.info('mock', 'Зупинка Mock-сайту...');
    await handle.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  handle
    .start()
    .then((url) => {
      logger.info('mock', `Mock-сайт Hamzabeyli запущено: ${url}/randevu/al?park=hamzabeyli&lang=uk`);
    })
    .catch((err) => {
      logger.error('mock', `Не вдалося запустити Mock-сайт: ${String(err)}`);
      process.exit(1);
    });
}
