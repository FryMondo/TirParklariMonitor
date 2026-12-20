import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';
import { validDate } from '../src/core.js';
import { formatError, formatIsoIstanbul, Logger } from '../src/logger.js';
import { integer } from '../src/poll-config.js';
import { options } from '../src/booking/live-options.js';
import { dateLabel } from '../src/view.js';
import { RealDataProxy } from './proxy.js';
import { MockState, type DayPresetAction, type StartHoldPayload } from './state.js';
import { isValidTurnstileMode, TurnstileService, type TurnstileMode } from './turnstile.js';

export type MockServerOptions = {
  host?: string;
  port?: number;
  state?: MockState;
  proxy?: RealDataProxy;
  turnstile?: TurnstileService;
  realBaseUrl?: string;
  proxyFetch?: typeof fetch;
  proxyTimeoutMs?: number;
  turnstileMode?: TurnstileMode;
  turnstileSiteKey?: string;
  turnstileSecretKey?: string;
  turnstileFetch?: typeof fetch;
  logger?: Logger;
  holdSeconds?: number;
  fixedOtp?: string;
  now?: () => Date;
  adminDisabled?: boolean;
  demoLoopSeconds?: number;
  demoLoopIntervalMs?: number;
};

export type MockServerHandle = {
  server: Server;
  state: MockState;
  proxy: RealDataProxy;
  turnstile: TurnstileService;
  start: () => Promise<string>;
  stop: () => Promise<void>;
  getUrl: () => string;
};

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'public');
const MAX_BODY_BYTES = 64 * 1024;
const DEMO_LOOP_TARGETS: ReadonlyArray<{ dayOffset: number; dakika: number; openKalan: number }> = [
  { dayOffset: 1, dakika: 660, openKalan: 2 }, // tomorrow 11:00-11:30
  { dayOffset: 1, dakika: 840, openKalan: 3 }, // tomorrow 14:00-14:30
  { dayOffset: 1, dakika: 1020, openKalan: 1 }, // tomorrow 17:00-17:30
  { dayOffset: 2, dakika: 900, openKalan: 2 }, // day+2 15:00-15:30
];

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

function renderBookingPage(template: string, state: MockState, turnstile: TurnstileService): string {
  const { html: dateTabs, activeTabId } = buildDateTabs(state);
  const csrfToken = state.issueCsrfToken();
  const cfg = state.getConfig();
  const tsClient = turnstile.getClientConfig();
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
    .replaceAll('{{DEFAULT_OTP}}', escapeHtml(cfg.fixedOtp))
    .replaceAll('{{VALIDATION_ENABLED}}', cfg.validationEnabled ? 'true' : 'false')
    .replaceAll('{{OTP_MODE}}', escapeHtml(cfg.otpMode))
    .replaceAll('{{TURNSTILE_MODE}}', escapeHtml(tsClient.mode))
    .replaceAll('{{TURNSTILE_SITEKEY}}', escapeHtml(tsClient.siteKey))
    .replaceAll('{{DATA_SOURCE}}', escapeHtml(cfg.dataSource))
    .replaceAll('{{ACTIVE_TAB_ID}}', escapeHtml(activeTabId))
    .replace('{{DATE_TABS}}', dateTabs)
    .replace('{{BELGE_OPTIONS}}', belgeOptions)
    .replace('{{KATEGORI_OPTIONS}}', kategoriOptions)
    .replace('{{UYRUK_OPTIONS}}', uyrukOptions)
    .replace('{{COUNTRY_OPTIONS}}', countryOptions);
}

function waitCancellable(ms: number, req: IncomingMessage): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolveWait) => {
    const timer = setTimeout(() => {
      req.off('close', onClose);
      resolveWait(true);
    }, ms);
    const onClose = () => {
      clearTimeout(timer);
      resolveWait(false);
    };
    req.once('close', onClose);
  });
}

function applyExternalHoldsToAvailability(
  avail: ReturnType<MockState['getAvailability']>,
  state: MockState,
): ReturnType<MockState['getAvailability']> {
  const dilimler = avail.dilimler.map((slot) => {
    const used = state.countExternalHoldsForSlot(avail.gun, slot.baslangicDakika);
    if (used <= 0) return { ...slot };
    const kalan = Math.max(0, slot.kalan - used);
    return {
      ...slot,
      kalan,
      acik: kalan > 0 && !slot.kapali ? slot.acik : false,
    };
  });
  const gunKalan = dilimler.reduce((sum, s) => sum + s.kalan, 0);
  const gunAlinabilir = dilimler.reduce(
    (sum, s) => sum + (s.kalan > 0 && s.acik && !s.kapali ? s.kalan : 0),
    0,
  );
  return {
    ...avail,
    gunKalan,
    gunAlinabilir,
    dilimler,
  };
}

function buildAdminSnapshot(state: MockState, proxy: RealDataProxy, turnstile: TurnstileService, now: () => Date) {
  const nowMs = now().valueOf();
  const cfg = state.getConfig();
  const dates = state.getWindowDates();
  const days = dates.map((date) => ({
    date,
    label: dateLabel(date),
    pastCutoffMinutes: state.getPastCutoffMinutes(date),
    availability: state.getAvailability(date),
  }));
  const holds = state.getActiveHolds().map((h) => ({
    otpId: h.otpId,
    gun: h.gun,
    dilimBaslangicDakika: h.dilimBaslangicDakika,
    saat: h.saat,
    cekiciPlaka: h.cekiciPlaka,
    dorsePlaka: h.dorseYok ? '—' : h.dorsePlaka,
    maskeliTelefon: h.maskeliTelefon,
    otpCode: h.otpCode,
    external: Boolean(h.external),
    remainingSeconds: Math.max(0, Math.ceil((h.expiresAt - nowMs) / 1000)),
    createdAt: formatIsoIstanbul(new Date(h.createdAt)),
  }));
  const activeFlashes = state.getActiveFlashes().map((f) => ({
    ...f,
    remainingSeconds: Math.max(0, Math.ceil((f.expiresAt - nowMs) / 1000)),
  }));

  return {
    ok: true,
    config: {
      ...cfg,
      proxyIntervalSec: proxy.getIntervalSec(),
      turnstileMode: turnstile.getMode(),
    },
    turnstile: turnstile.getClientConfig(),
    lastSiteverify: turnstile.getLastVerify(),
    proxy: proxy.getStatus(),
    dates,
    days,
    activeFlashes,
    holds,
    bookings: state.getBookings(),
    sunucuZamani: formatIsoIstanbul(now()),
  };
}

export function createMockServer(opts: MockServerOptions = {}): MockServerHandle {
  const host = opts.host ?? 'localhost';
  const requestedPort = opts.port ?? 8787;
  const now = opts.now ?? (() => new Date());
  const logger = opts.logger;
  const adminDisabled = Boolean(opts.adminDisabled);
  const demoLoopMs =
    opts.demoLoopIntervalMs !== undefined
      ? Math.max(0, opts.demoLoopIntervalMs)
      : (opts.demoLoopSeconds ?? 0) > 0
        ? (opts.demoLoopSeconds ?? 0) * 1000
        : 0;

  const indexTemplate = readFileSync(join(PUBLIC_DIR, 'index.html'), 'utf8');
  const adminHtml = readFileSync(join(PUBLIC_DIR, 'admin.html'), 'utf8');
  const siteCss = readFileSync(join(PUBLIC_DIR, 'site.css'), 'utf8');
  const randevuJs = readFileSync(join(PUBLIC_DIR, 'randevu.js'), 'utf8');
  const adminJs = readFileSync(join(PUBLIC_DIR, 'admin.js'), 'utf8');

  let baseUrl = `http://${host}:${requestedPort}`;
  const state =
    opts.state ??
    new MockState({
      now,
      holdSeconds: opts.holdSeconds,
      fixedOtp: opts.fixedOtp,
      baseUrl,
      proxyDisabled: adminDisabled,
    });
  if (adminDisabled) {
    state.disableProxy();
  }
  const proxy =
    opts.proxy ??
    new RealDataProxy({
      realBaseUrl: opts.realBaseUrl,
      timeoutMs: opts.proxyTimeoutMs,
      fetchImpl: opts.proxyFetch,
      now,
      logger,
    });
  const turnstile =
    opts.turnstile ??
    new TurnstileService({
      initialMode: opts.turnstileMode ?? 'off',
      customSiteKey: opts.turnstileSiteKey,
      customSecretKey: opts.turnstileSecretKey,
      fetchImpl: opts.turnstileFetch,
      now,
      logger,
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
        const html = renderBookingPage(indexTemplate, state, turnstile);
        sendHtml(res, 200, html);
        return;
      }

      if (adminDisabled && (pathname === '/admin' || pathname === '/admin/')) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      if (adminDisabled && pathname.startsWith('/admin/api/')) {
        sendJson(res, 404, { ok: false, hata: 'not_found', sunucuZamani: formatIsoIstanbul(now()) });
        return;
      }

      if (method === 'GET' && pathname === '/admin') {
        sendHtml(res, 200, adminHtml);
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

      if (method === 'GET' && pathname === '/js/admin.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(adminJs);
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/mock/runtime') {
        const cfg = state.getConfig();
        sendJson(res, 200, {
          ok: true,
          validationEnabled: cfg.validationEnabled,
          otpMode: cfg.otpMode,
          fixedOtp: cfg.fixedOtp,
          dataSource: adminDisabled ? 'mock' : cfg.dataSource,
          turnstile: turnstile.getClientConfig(),
          sunucuZamani: formatIsoIstanbul(now()),
        });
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

        const cfg = state.getConfig();
        if (cfg.faultMode === 'http_429') {
          logger?.warn('mock', `Fault injection: HTTP 429 on availability ${gun}`);
          res.writeHead(429, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Retry-After': '10',
          });
          res.end(
            JSON.stringify({
              ok: false,
              hata: 'rate_limited',
              ayrinti: 'Симуляція HTTP 429 (Rate Limit).',
              sunucuZamani: formatIsoIstanbul(now()),
            }),
          );
          return;
        }
        if (cfg.faultMode === 'http_503') {
          logger?.warn('mock', `Fault injection: HTTP 503 on availability ${gun}`);
          sendJson(res, 503, {
            ok: false,
            hata: 'service_unavailable',
            ayrinti: 'Симуляція HTTP 503 (Помилка сервера).',
            sunucuZamani: formatIsoIstanbul(now()),
          });
          return;
        }
        if (cfg.faultMode === 'html_response') {
          logger?.warn('mock', `Fault injection: HTML response on availability ${gun}`);
          sendHtml(
            res,
            200,
            '<!doctype html><html lang="uk"><head><meta charset="utf-8"><title>Захист</title></head><body><h1>Перевірка безпеки</h1><p>Симуляція HTML замість JSON.</p></body></html>',
          );
          return;
        }
        if (cfg.faultMode === 'delay' && cfg.faultDelayMs > 0) {
          logger?.debug('mock', `Fault injection: delay ${cfg.faultDelayMs} ms on availability ${gun}`);
          const alive = await waitCancellable(cfg.faultDelayMs, req);
          if (!alive) return;
        }

        if (!adminDisabled && cfg.dataSource === 'proxy') {
          try {
            const upstream = await proxy.getAvailability(gun);
            const availability = applyExternalHoldsToAvailability(upstream, state);
            logger?.debug('mock', `GET proxy availability ${gun}: free=${availability.gunAlinabilir}`);
            sendJson(res, 200, availability);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger?.warn('mock', `Proxy error for ${gun}: ${msg}`);
            sendJson(res, 502, {
              ok: false,
              hata: 'proxy_upstream_error',
              ayrinti: `Не вдалося отримати реальні дані з tirparklari.com.tr: ${msg}`,
              sunucuZamani: formatIsoIstanbul(now()),
            });
          }
          return;
        }

        const availability = state.getAvailability(gun);
        logger?.debug('mock', `GET availability ${gun}: free=${availability.gunAlinabilir}`);
        sendJson(res, 200, availability);
        return;
      }

      if (pathname.startsWith('/admin/api/')) {
        if (method === 'GET' && pathname === '/admin/api/state') {
          sendJson(res, 200, buildAdminSnapshot(state, proxy, turnstile, now));
          return;
        }

        if (method === 'PATCH' && pathname === '/admin/api/config') {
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

          try {
            if (body.turnstileMode !== undefined && !isValidTurnstileMode(body.turnstileMode)) {
              throw new Error(`turnstileMode: некоректний режим "${String(body.turnstileMode)}".`);
            }
            if (body.proxyIntervalSec !== undefined) {
              const sec = Number(body.proxyIntervalSec);
              if (!Number.isInteger(sec) || sec < 10 || sec > 300) {
                throw new Error('proxyIntervalSec: очікується ціле число 10–300.');
              }
            }

            const statePatch: Parameters<MockState['updateConfig']>[0] = {};
            if (body.holdSeconds !== undefined) statePatch.holdSeconds = Number(body.holdSeconds);
            if (body.fixedOtp !== undefined) statePatch.fixedOtp = String(body.fixedOtp);
            if (body.otpMode !== undefined) statePatch.otpMode = body.otpMode as 'fixed' | 'random';
            if (body.validationEnabled !== undefined) {
              if (typeof body.validationEnabled !== 'boolean') {
                throw new Error('validationEnabled: очікується boolean.');
              }
              statePatch.validationEnabled = body.validationEnabled;
            }
            if (body.dataSource !== undefined) statePatch.dataSource = body.dataSource as 'mock' | 'proxy';
            if (body.faultMode !== undefined) statePatch.faultMode = body.faultMode as typeof statePatch.faultMode;
            if (body.faultDelayMs !== undefined) statePatch.faultDelayMs = Number(body.faultDelayMs);
            if (body.resendCooldownSeconds !== undefined) {
              statePatch.resendCooldownSeconds = Number(body.resendCooldownSeconds);
            }

            const prevCfg = state.getConfig();
            const updatedCfg = state.updateConfig(statePatch);
            if (body.proxyIntervalSec !== undefined) {
              proxy.setIntervalSec(Number(body.proxyIntervalSec));
            }
            if (body.turnstileMode !== undefined) {
              turnstile.setMode(body.turnstileMode);
            }
            if (prevCfg.dataSource !== updatedCfg.dataSource && updatedCfg.dataSource === 'proxy') {
              proxy.clearCache();
            }

            logger?.info(
              'mock',
              `[admin] Config updated: source=${updatedCfg.dataSource}, validation=${updatedCfg.validationEnabled ? 'strict' : 'relaxed'}, turnstile=${turnstile.getMode()}, fault=${updatedCfg.faultMode}`,
            );

            sendJson(res, 200, {
              ok: true,
              config: {
                ...updatedCfg,
                proxyIntervalSec: proxy.getIntervalSec(),
                turnstileMode: turnstile.getMode(),
              },
              turnstile: turnstile.getClientConfig(),
              proxy: proxy.getStatus(),
              sunucuZamani: formatIsoIstanbul(now()),
            });
          } catch (err) {
            sendJson(res, 400, {
              ok: false,
              hata: 'validation_error',
              ayrinti: err instanceof Error ? err.message : 'Помилка оновлення конфігурації.',
              sunucuZamani: formatIsoIstanbul(now()),
            });
          }
          return;
        }

        if (method === 'POST' && pathname === '/admin/api/slot') {
          let body: Record<string, unknown>;
          try {
            body = await readJsonBody(req);
          } catch {
            sendJson(res, 400, { ok: false, hata: 'invalid_json', ayrinti: 'Некоректне JSON-тіло запиту.', sunucuZamani: formatIsoIstanbul(now()) });
            return;
          }
          const date = typeof body.date === 'string' ? body.date.trim() : '';
          const dakika = Number(body.baslangicDakika);
          if (!validDate(date) || !Number.isInteger(dakika)) {
            sendJson(res, 400, { ok: false, hata: 'validation_error', ayrinti: 'Вкажіть коректні date та baslangicDakika.', sunucuZamani: formatIsoIstanbul(now()) });
            return;
          }
          if (state.isSlotPast(date, dakika)) {
            sendJson(res, 409, { ok: false, hata: 'slot_expired', ayrinti: 'Неможливо змінити слот, час якого вже минув.', sunucuZamani: formatIsoIstanbul(now()) });
            return;
          }
          const patch: Parameters<MockState['setSlot']>[2] = {};
          if (body.kalan !== undefined) patch.kalan = Number(body.kalan);
          if (body.acik !== undefined) patch.acik = Boolean(body.acik);
          if (body.kapali !== undefined) patch.kapali = Boolean(body.kapali);
          if (body.kapasite !== undefined) patch.kapasite = Number(body.kapasite);

          const slot = state.setSlot(date, dakika, patch);
          if (!slot) {
            sendJson(res, 404, { ok: false, hata: 'slot_not_found', ayrinti: 'Слот не знайдено у поточному вікні.', sunucuZamani: formatIsoIstanbul(now()) });
            return;
          }
          logger?.info('mock', `[admin] Slot ${date} ${slot.baslangic}-${slot.bitis}: kalan=${slot.kalan}, acik=${slot.acik}, kapali=${slot.kapali}`);
          sendJson(res, 200, {
            ok: true,
            date,
            slot,
            availability: state.getAvailability(date),
            sunucuZamani: formatIsoIstanbul(now()),
          });
          return;
        }

        if (method === 'POST' && pathname === '/admin/api/day/preset') {
          let body: Record<string, unknown>;
          try {
            body = await readJsonBody(req);
          } catch {
            sendJson(res, 400, { ok: false, hata: 'invalid_json', ayrinti: 'Некоректне JSON-тіло запиту.', sunucuZamani: formatIsoIstanbul(now()) });
            return;
          }
          const date = typeof body.date === 'string' ? body.date.trim() : '';
          const action = typeof body.action === 'string' ? body.action.trim() : '';
          if (!validDate(date)) {
            sendJson(res, 400, { ok: false, hata: 'invalid_date', ayrinti: 'Очікується коректна дата YYYY-MM-DD.', sunucuZamani: formatIsoIstanbul(now()) });
            return;
          }
          try {
            const result = state.applyDayPreset(date, {
              action: action as DayPresetAction,
              count: body.count !== undefined ? Number(body.count) : undefined,
              baslangicDakika: body.baslangicDakika !== undefined ? Number(body.baslangicDakika) : undefined,
              durationSec: body.durationSec !== undefined ? Number(body.durationSec) : undefined,
              kalan: body.kalan !== undefined ? Number(body.kalan) : undefined,
            });
            logger?.info('mock', `[admin] Preset ${action} applied for ${date} (free=${result.availability.gunAlinabilir})`);
            sendJson(res, 200, {
              ok: true,
              date,
              action,
              availability: result.availability,
              ...(result.flash ? { flash: result.flash } : {}),
              sunucuZamani: formatIsoIstanbul(now()),
            });
          } catch (err) {
            sendJson(res, 400, {
              ok: false,
              hata: 'validation_error',
              ayrinti: err instanceof Error ? err.message : 'Помилка виконання пресету.',
              sunucuZamani: formatIsoIstanbul(now()),
            });
          }
          return;
        }

        if (method === 'POST' && pathname === '/admin/api/proxy/snapshot') {
          let body: Record<string, unknown> = {};
          try {
            body = await readJsonBody(req);
          } catch {
            sendJson(res, 400, { ok: false, hata: 'invalid_json', ayrinti: 'Некоректне JSON-тіло запиту.', sunucuZamani: formatIsoIstanbul(now()) });
            return;
          }
          const dates =
            Array.isArray(body.dates) && body.dates.every((d): d is string => typeof d === 'string' && validDate(d))
              ? body.dates
              : state.getWindowDates();

          const { days, errors } = await proxy.fetchSnapshot(dates);
          const { updatedDates } = state.applySnapshot(days);
          if (updatedDates.length === 0 && Object.keys(errors).length > 0) {
            sendJson(res, 502, {
              ok: false,
              hata: 'proxy_snapshot_failed',
              ayrinti: 'Не вдалося отримати жодного дня з реального сайту.',
              errors,
              proxy: proxy.getStatus(),
              sunucuZamani: formatIsoIstanbul(now()),
            });
            return;
          }
          logger?.info('mock', `[admin] Snapshot of real data saved to Mock: updated ${updatedDates.length} day(s)`);
          sendJson(res, 200, {
            ok: true,
            updatedDates,
            errors,
            proxy: proxy.getStatus(),
            sunucuZamani: formatIsoIstanbul(now()),
          });
          return;
        }

        if (method === 'DELETE' && pathname.startsWith('/admin/api/holds/')) {
          const otpId = decodeURIComponent(pathname.slice('/admin/api/holds/'.length));
          const released = state.releaseHold(otpId);
          if (!released) {
            sendJson(res, 404, { ok: false, hata: 'hold_not_found', ayrinti: 'Активне утримання не знайдено.', sunucuZamani: formatIsoIstanbul(now()) });
            return;
          }
          logger?.info('mock', `[admin] Released hold otpId=${otpId}`);
          sendJson(res, 200, { ok: true, otpId, sunucuZamani: formatIsoIstanbul(now()) });
          return;
        }

        if (method === 'DELETE' && pathname === '/admin/api/bookings') {
          const cleared = state.clearBookings();
          logger?.info('mock', `[admin] Cleared confirmed bookings: ${cleared}`);
          sendJson(res, 200, { ok: true, cleared, sunucuZamani: formatIsoIstanbul(now()) });
          return;
        }

        sendJson(res, 404, { ok: false, hata: 'not_found', sunucuZamani: formatIsoIstanbul(now()) });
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
          const tsVerify = await turnstile.verify(turnstileToken, req.socket.remoteAddress);
          if (!tsVerify.success) {
            sendJson(res, 400, {
              ok: false,
              hata: 'captcha_failed',
              ayrinti: `Перевірку Turnstile не пройдено (${tsVerify.errorCodes.join(', ') || 'failed'}).`,
              errorCodes: tsVerify.errorCodes,
              sunucuZamani: formatIsoIstanbul(now()),
            });
            return;
          }

          let externalSlot;
          if (!adminDisabled && state.getConfig().dataSource === 'proxy') {
            const gun = typeof body.gun === 'string' ? body.gun.trim() : '';
            const dakika = Number(body.dilimBaslangicDakika);
            if (validDate(gun) && Number.isInteger(dakika)) {
              try {
                const upstream = await proxy.getAvailability(gun);
                externalSlot = upstream.dilimler.find((s) => s.baslangicDakika === dakika);
              } catch (err) {
                sendJson(res, 502, {
                  ok: false,
                  hata: 'proxy_upstream_error',
                  ayrinti: `Не вдалося перевірити слот у Proxy: ${err instanceof Error ? err.message : String(err)}`,
                  sunucuZamani: formatIsoIstanbul(now()),
                });
                return;
              }
            }
          }

          const result = state.startHold(body as StartHoldPayload, externalSlot ? { externalSlot } : undefined);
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

  let demoTimer: ReturnType<typeof setInterval> | undefined;
  let demoIndex = 0;
  let demoIsOpen = false;
  let activeDemoSlot: { date: string; dakika: number } | undefined;

  const clearDemoTimer = () => {
    if (demoTimer) {
      clearInterval(demoTimer);
      demoTimer = undefined;
    }
  };

  const runDemoTick = () => {
    const dates = state.getWindowDates();
    if (!demoIsOpen) {
      const target = DEMO_LOOP_TARGETS[demoIndex % DEMO_LOOP_TARGETS.length];
      const date = dates[target.dayOffset];
      if (!date || state.isSlotPast(date, target.dakika)) {
        demoIndex = (demoIndex + 1) % DEMO_LOOP_TARGETS.length;
        return;
      }
      const updated = state.setSlot(date, target.dakika, { kalan: target.openKalan, acik: true, kapali: false });
      if (updated) {
        activeDemoSlot = { date, dakika: target.dakika };
        demoIsOpen = true;
        logger?.info('mock', `[demo] Opened slot ${date} ${updated.baslangic}-${updated.bitis} (kalan=${updated.kalan})`);
      }
      return;
    }
    if (activeDemoSlot && dates.includes(activeDemoSlot.date) && !state.isSlotPast(activeDemoSlot.date, activeDemoSlot.dakika)) {
      const updated = state.setSlot(activeDemoSlot.date, activeDemoSlot.dakika, { kalan: 0, acik: false, kapali: false });
      if (updated) {
        logger?.info('mock', `[demo] Closed slot ${activeDemoSlot.date} ${updated.baslangic}-${updated.bitis}`);
      }
    }
    activeDemoSlot = undefined;
    demoIsOpen = false;
    demoIndex = (demoIndex + 1) % DEMO_LOOP_TARGETS.length;
  };

  server.on('close', clearDemoTimer);

  const getUrl = () => baseUrl;

  const start = () =>
    new Promise<string>((resolveStart, rejectStart) => {
      server.once('error', rejectStart);
      server.listen(requestedPort, host, () => {
        server.off('error', rejectStart);
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
        baseUrl = `http://${host}:${actualPort}`;
        if (demoLoopMs > 0 && !demoTimer) {
          demoTimer = setInterval(runDemoTick, demoLoopMs);
          demoTimer.unref();
        }
        resolveStart(baseUrl);
      });
    });

  const stop = () =>
    new Promise<void>((resolveStop, rejectStop) => {
      clearDemoTimer();
      state.dispose();
      if (!server.listening) {
        resolveStop();
        return;
      }
      server.close((err) => {
        if (err) rejectStop(err);
        else resolveStop();
      });
    });

  return { server, state, proxy, turnstile, start, stop, getUrl };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const cfg = loadConfig();
  const proxyTimeoutMs = integer(process.env, 'REQUEST_TIMEOUT_SECONDS', 10, 1, 300) * 1000;
  const logger = new Logger({
    dir: 'logs',
    level: cfg.logLevel,
    consoleLevel: 'warn',
    echoToConsole: true,
  });
  const handle = createMockServer({
    host: cfg.mockHost,
    port: cfg.mockPort,
    holdSeconds: cfg.mockDefaultHoldSeconds,
    fixedOtp: cfg.mockDefaultOtp,
    realBaseUrl: cfg.realBaseUrl,
    proxyTimeoutMs,
    turnstileSiteKey: cfg.turnstile.siteKey,
    turnstileSecretKey: cfg.turnstile.secretKey,
    adminDisabled: cfg.mockAdminDisabled,
    demoLoopSeconds: cfg.mockDemoLoopSeconds,
    logger,
  });

  const shutdown = async () => {
    logger.info('mock', 'Stopping Mock site...');
    await handle.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  handle
    .start()
    .then((url) => {
      logger.info('mock', `Hamzabeyli Mock site started: ${url}/randevu/al?park=hamzabeyli&lang=uk`);
      if (cfg.mockAdminDisabled) {
        logger.info('mock', 'Mock site admin panel and proxy mode are disabled (MOCK_ADMIN_DISABLED=true).');
      } else {
        logger.info('mock', `Mock site admin panel: ${url}/admin`);
      }
      if (cfg.mockDemoLoopSeconds > 0) {
        logger.info('mock', `Demo slot loop enabled (interval: ${cfg.mockDemoLoopSeconds} s).`);
      }
    })
    .catch((err) => {
      logger.error('mock', `Failed to start Mock site: ${formatError(err)}`);
      process.exit(1);
    });
}
