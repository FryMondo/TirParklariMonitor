import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { loadConfig } from '../src/config.js';
import { openRequestState } from '../src/request-state.js';
import { RequestCoordinator, type Result } from '../src/request-coordinator.js';
import { retryAfter } from '../src/http.js';
import { pollConfig } from '../src/poll-config.js';
import { fallbackDates, istanbulDate } from '../src/core.js';
import { validateTiming } from '../src/booking/job.js';
import { options } from '../src/booking/live-options.js';
import { Attempt, evaluateCandidate, fillLive, observe, validate, type LiveJob } from '../src/booking/live.js';
import { dateRange, RangeSchedule, challengeFailure, challengeTextFailure } from '../src/booking/diagnostics.js';
import { localSignal, MetricsRecorder, notice } from '../src/metrics.js';
import { siteUrl, stillSelected, turnstileState } from '../src/booking/browser.js';
import { formatDuration, Logger, type LogComponent } from '../src/logger.js';
import type { LogLevel } from '../src/config.js';

function msUntilIstanbulMidnight(now: Date): number {
  const nextMidnight = new Date(`${istanbulDate(now)}T00:00:00+03:00`).valueOf() + 86_400_000;
  return Math.max(1000, nextMidnight - now.valueOf());
}

export async function main(
  dir = '.',
  launch = () => chromium.launch({ headless: false }),
  terminal = () => createInterface({ input: stdin, output: stdout }),
  wait: (ms: number, signal: AbortSignal) => Promise<void> = (ms, signal) => sleep(ms, undefined, { signal }),
) {
  const appConfig = loadConfig();
  const storage = openRequestState(join(dir, 'data'));
  const rl = terminal();
  const control = new AbortController();
  const signal = control.signal;
  const interrupt = () => control.abort('ctrl_c');
  const terminate = () => control.abort('sigterm');
  rl.on('SIGINT', interrupt);
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  const ask = async (q: string) => (await rl.question(q + ' ', { signal })).trim();
  const yes = async (q: string) => (await ask(q + ' [так/ні]')).toLowerCase() === 'так';
  async function required(q: string) {
    let value = '';
    while (!value) value = await ask(q);
    return value;
  }
  async function choose(key: keyof typeof options, label: string, defaultValue: string) {
    console.log(label, options[key].map((item) => item.value + ' = ' + item.label).join(', '));
    for (;;) {
      const value = (await ask('Значення [' + defaultValue + ']')) || defaultValue;
      if (options[key].some((o) => o.value === value)) return value;
    }
  }

  let db: DatabaseSync | undefined;
  let browser: Browser | undefined;
  let attempt: Attempt | undefined;
  let started = false;
  let attemptDetectedPerf: number | undefined;
  let attemptDate = '';
  let attemptMetricRecorded = true;

  const rawRetention = Number(process.env.LOG_RETENTION_DAYS);
  const retentionDays = Number.isInteger(rawRetention) && rawRetention > 0 ? rawRetention : 30;
  const logger = new Logger({ retentionDays, dir: join(dir, 'logs'), level: appConfig.logLevel });
  const metrics = new MetricsRecorder({ dir: join(dir, 'logs'), mode: appConfig.isReal ? 'real' : 'mock' });
  const report = (s: string, component: LogComponent = 'live', level: LogLevel = 'info') => {
    console.log(s);
    logger.log(level, component, s);
  };
  const recordAttemptOutcome = (outcome: string): number | undefined => {
    if (attemptDetectedPerf === undefined) return undefined;
    const elapsedMs = performance.now() - attemptDetectedPerf;
    if (attemptMetricRecorded) return elapsedMs;
    attemptMetricRecorded = true;
    metrics.timing('booking_attempt_total_ms', elapsedMs, { outcome, date: attemptDate });
    metrics.count('booking_attempts_total', 1, { outcome });
    return elapsedMs;
  };

  let endReason = 'error';
  let lastStatus = '';
  let lastSuccess: number | undefined;
  const displayTime = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Istanbul', dateStyle: 'short', timeStyle: 'medium' });

  function showStatus(state: string, detail = '', key = state, level: LogLevel = 'info') {
    if (lastStatus === key) return;
    lastStatus = key;
    report(state + (detail ? ' · ' + detail : ''), 'live', level);
  }

  function showProgress(result: Result) {
    if (result.receivedAt !== undefined) lastSuccess = Math.max(lastSuccess ?? 0, result.receivedAt);
    const last = lastSuccess === undefined ? 'Успішних перевірок немає.' : `Остання успішна перевірка ${displayTime.format(lastSuccess)} (TR).`;
    const recovery = result.recovery!;
    if (recovery.phase === 'blocked') {
      endReason = 'storage_blocked';
      throw Error('Сховище заблоковане');
    }
    const next = recovery.nextAt ?? result.nextAt ?? 0;
    const remaining = Math.max(0, Math.ceil((next - Date.now()) / 1000));
    const deadline = remaining ? ` Наступна перевірка приблизно через ${remaining} с.` : '';
    if (recovery.phase === 'cooldown') {
      showStatus('WAITING_FOR_COOLDOWN', `Діє пауза Retry-After.${deadline} ${last}`, `cooldown:${remaining ? next : 0}`, 'warn');
    } else {
      showStatus('SEARCHING', `Очікуємо вільний слот (${last})`, 'searching');
    }
    return false;
  }

  try {
    db = new DatabaseSync(join(dir, 'data', 'request-state.db'));
    db.exec('PRAGMA busy_timeout=5000;');
    attempt = new Attempt(db);
    const prior = attempt.current;
    if (prior) {
      if (['BOOKED', 'EXPIRED', 'CANCELLED'].includes(String(prior.state))) attempt.clear();
      else {
        console.log('Попередня спроба має невідомий результат.', prior.date, prior.slot, 'Перевірте офіційний розділ «Мої записи».');
        if ((await ask('Лише після встановлення результату введіть ПЕРЕВІРЕНО для закриття цієї спроби.')) === 'ПЕРЕВІРЕНО') attempt.clear();
        endReason = 'previous_attempt_unresolved';
        return;
      }
    }

    const cfg = pollConfig();
    const requests = new RequestCoordinator({
      ...cfg,
      store: storage,
      signal,
      respectRetryAfter: appConfig.respectRetryAfter,
      logger,
      metrics,
    });
    const measure = (name: string, stageStarted: number) => metrics.timing(name, performance.now() - stageStarted);

    report(`INITIALIZING · режим: ${appConfig.isReal ? 'real' : 'mock'}, інтервал: ${formatDuration(cfg.periodInterval)}, ціль: ${appConfig.targetBaseUrl}`);

    let range: [string, string];
    let job: LiveJob;
    for (;;) {
      try {
        range = dateRange(await ask('Дата YYYY-MM-DD або діапазон 28.11.2026..29.11.2026'));
      } catch {
        signal.throwIfAborted();
        console.log('Перевірте дати.');
        continue;
      }
      const date = range[0];
      const start = await ask('Початок HH:mm');
      const end = await ask('Кінець HH:mm (до 24:00)');
      const tractor = await required('Номер тягача');
      const trailer = (await yes('Є причеп?')) ? await required('Номер причепа') : '';
      const loaded = await yes('Є вантаж?');
      const document = loaded ? await choose('inBelgeTuru', 'Документ', '1') : '';
      const mrn = loaded ? await ask(document === '1' ? 'MRN' : 'MRN (якщо є)') : '';
      const category = await choose('inKategori', 'Категорія', '5');
      const nationality = await choose('inUyruk', 'Громадянство', '2');
      const country = await choose('inCountry', 'Країна телефону', 'UA');
      const phone = await ask('Номер телефону');
      try {
        job = validate({ date, start, end, tractor, trailer, loaded, document, mrn, category, nationality, country, phone });
        validateTiming({ ...job, date: range[1] }, new Date());
        break;
      } catch {
        console.log('Перевірте дату, діапазон, документ і номер телефону. Повторіть введення.');
      }
    }

    console.log('Hamzabeyli · WhatsApp', range.join(' .. '), job.start + '–' + job.end, 'країна', job.country, 'категорія', job.category, 'документ', job.document);
    if (!(await yes('Підтвердити дані і розпочати пошук?'))) {
      endReason = 'search_declined';
      return;
    }

    const schedule = new RangeSchedule(range, cfg.periodInterval);
    search: for (;;) {
      const scheduled = performance.now();
      while (schedule.waitMs) await wait(Math.min(2147483647, schedule.waitMs), signal);
      measure('scheduler_wait_ms', scheduled);
      const now = new Date();
      try {
        validateTiming({ ...job, date: range[1] }, now);
      } catch {
        endReason = 'date_range_expired';
        return;
      }
      const window = fallbackDates(4, [], now).filter((date) => {
        try {
          validateTiming({ ...job, date }, now);
          return true;
        } catch {
          return false;
        }
      });
      const day = schedule.take(window);
      if (!day) {
        const waitMs = Math.max(1000, Math.min(10_000, msUntilIstanbulMidnight(now)));
        showStatus('WAITING_FOR_DATE', `Дата ще поза календарем TirParklari. Наступна перевірка через ${formatDuration(waitMs)}.`);
        await wait(waitMs, signal);
        continue;
      }

      job = { ...job, date: day };
      const cached = requests.snapshot(day, cfg.periodInterval);
      if (showProgress(cached)) return;
      const deferred = Date.now() < (cached.nextAt ?? 0);
      const result = deferred ? cached : await requests.request(day, cfg.periodInterval, 'console');
      schedule.complete();

      const selecting = performance.now();
      const selection = evaluateCandidate(job, result, new Date());
      const { slot } = selection;
      const successfulLookup = !deferred && result.data && !result.restored && !result.error && result.completedAt === result.receivedAt;
      if (successfulLookup) {
        logger.debug('live', `Відбір слота ${day}: доступних=${selection.available}, підходящих=${selection.matching}, стан=${result.state}, результат=${selection.reason}.`);
      }
      measure('candidate_selection_ms', selecting);

      if (!slot) {
        if (showProgress(result)) return;
        if (result.recovery?.phase === 'cooldown') schedule.complete((result.nextAt ?? 0) - Date.now());
        continue;
      }

      attemptDetectedPerf = performance.now();
      attemptDate = job.date;
      attemptMetricRecorded = false;
      metrics.count('slots_detected_total', 1, { date: job.date, event: 'new' });

      const label = slot.baslangic + '–' + slot.bitis;
      localSignal(metrics);
      console.log(job.date, label, slot.kalan, 'місць ·', new Date(result.receivedAt!).toLocaleString('uk-UA', { timeZone: 'Europe/Istanbul' }), '(TR)', notice());
      attempt.begin(job.date, label);
      started = true;
      report(`PREPARING_FORM ${job.date} ${label} · знайдено слот (${slot.kalan} місць), відкриваю форму бронювання.`);

      let stageStart = performance.now();
      browser = await launch();
      const browserStartupMs = performance.now() - stageStart;
      metrics.timing('browser_startup_ms', browserStartupMs);

      stageStart = performance.now();
      const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
      metrics.timing('context_creation_ms', performance.now() - stageStart);

      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      context.on('page', (extra) => {
        if (extra !== page) void extra.close().catch(() => {});
      });
      page.on('crash', () => control.abort('browser_crash'));

      let ready = false;
      let submitted = false;
      let limited = false;
      let verifyAt = 0;
      let submittedAt = 0;
      let held = false;
      let challengeFailed = false;
      let clientSuccess = false;
      let slotLostOnSubmit: string | undefined;
      let pageLoadedPerf: number | undefined;
      let baslatStartPerf: number | undefined;
      let dogrulaStartPerf: number | undefined;

      const stage = () => (held ? 'HOLD_ACTIVE' : submitted ? 'SUBMISSION_PENDING' : ready ? 'AWAITING_CONFIRMATION' : 'PREPARING_FORM');
      const markTurnstileReady = () => {
        if (clientSuccess || pageLoadedPerf === undefined) return;
        clientSuccess = true;
        const turnstileMs = performance.now() - pageLoadedPerf;
        metrics.timing('turnstile_ready_ms', turnstileMs, { date: job.date });
        metrics.count('turnstile_events_total', 1, { stage: held ? 'dogrula' : 'baslat', result: 'ready' });
        logger.info('turnstile', `Перевірку Turnstile пройдено за ${formatDuration(turnstileMs)}.`);
      };
      const rejectChallenge = (code: string, resultTag: 'client_error' | 'server_rejected' = 'client_error') => {
        if (!challengeFailed) {
          const failedAt = stage();
          challengeFailed = true;
          ready = false;
          metrics.count('turnstile_events_total', 1, { stage: held ? 'dogrula' : 'baslat', result: resultTag });
          report(`CHALLENGE_FAILED stage=${failedAt} client=failure code=${code}`, 'turnstile', 'warn');
        }
      };

      page.on('console', (msg) => {
        const code = challengeFailure(msg.location().url, msg.text());
        if (code) rejectChallenge(code, 'client_error');
      });

      const formUrl = siteUrl();
      const origin = new URL(formUrl).origin;
      await context.addInitScript((allowRelaxedMock: boolean) => {
        document.addEventListener(
          'click',
          (e) => {
            if (!e.isTrusted || !(e.target instanceof Element)) return;
            if (e.target.closest('#btnKapiEvet') && document.querySelector<HTMLInputElement>('#inKapiOnay')?.checked) {
              document.documentElement.dataset.manualParkConfirmed = 'yes';
            } else if (
              allowRelaxedMock &&
              e.target.closest('#btnGonder') &&
              document.getElementById('randevuApp')?.dataset.validationEnabled === 'false'
            ) {
              document.documentElement.dataset.manualParkConfirmed = 'yes';
            }
          },
          true,
        );
      }, !appConfig.isReal);

      await context.route('**/*', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (!appConfig.isReal && url.origin === origin && url.pathname.startsWith('/admin/api/')) {
          return route.fallback();
        }
        if (limited || challengeFailed || signal.aborted) return route.abort();
        if (url.origin === origin && req.method() !== 'GET' && req.method() !== 'HEAD') {
          const form = new URL(page.url());
          if (form.origin !== origin || form.pathname !== '/randevu/al' || form.searchParams.get('park') !== 'hamzabeyli') return route.abort();
          const handler = url.searchParams.get('handler');
          if (handler === 'Baslat') {
            if (!ready || submitted || !(await stillSelected(page, job, slot)) || !(await page.evaluate(() => document.documentElement.dataset.manualParkConfirmed === 'yes')))
              return route.abort();
            if (!ready || challengeFailed || submitted || limited || signal.aborted) return route.abort();
            if (!clientSuccess && Boolean(req.headers()['x-turnstile']?.trim())) {
              markTurnstileReady();
            }
            submitted = true;
            submittedAt = Date.now();
            baslatStartPerf = performance.now();
            attempt!.state('SUBMISSION_PENDING');
            report('SUBMISSION_PENDING');
          } else if (handler === 'Dogrula' || handler === 'TekrarGonder') {
            if (!held) return route.abort();
            if (handler === 'Dogrula') {
              verifyAt = Date.now();
              dogrulaStartPerf = performance.now();
              attempt!.state('VERIFYING_OTP');
              report('VERIFYING_OTP');
            }
          } else if (handler !== 'Oturum') return route.abort();
        }
        await route.fallback();
      });

      page.on('response', (response) => {
        const respUrl = new URL(response.url());
        const host = respUrl.hostname;
        if (respUrl.origin === origin) {
          const handler = respUrl.searchParams.get('handler');
          if (handler === 'Baslat' && baslatStartPerf !== undefined) {
            const baslatMs = performance.now() - baslatStartPerf;
            baslatStartPerf = undefined;
            metrics.timing('baslat_request_ms', baslatMs, { status: response.status() });
            logger.info('live', `Запит Baslat завершено за ${formatDuration(baslatMs)} (HTTP ${response.status()}).`);
            if (!response.ok() && response.status() !== 429) {
              void response
                .json()
                .then((json: { hata?: unknown; errorCodes?: unknown } | null) => {
                  if (json?.hata === 'captcha_failed') {
                    const code =
                      Array.isArray(json.errorCodes) && json.errorCodes.length > 0
                        ? json.errorCodes.map(String).join(',')
                        : 'captcha_failed';
                    rejectChallenge(code, 'server_rejected');
                  } else if (response.status() === 409 && (json?.hata === 'slot_full' || json?.hata === 'slot_expired')) {
                    slotLostOnSubmit = String(json.hata);
                  }
                })
                .catch(() => {});
            }
          } else if (handler === 'Dogrula' && dogrulaStartPerf !== undefined) {
            const dogrulaMs = performance.now() - dogrulaStartPerf;
            dogrulaStartPerf = undefined;
            metrics.timing('otp_verify_ms', dogrulaMs, { status: response.status() });
            logger.info('live', `Запит Dogrula завершено за ${formatDuration(dogrulaMs)} (HTTP ${response.status()}).`);
            if (!response.ok()) {
              verifyAt = 0;
            }
          }
        }
        if (host === 'challenges.cloudflare.com' || (respUrl.origin === origin && response.status() >= 400)) {
          const ray = response.headers()['cf-ray'] ?? '';
          logger.debug('turnstile', `HTTP ${response.status()} на етапі ${stage()} (cf-ray=${/^[a-f0-9]{12,32}(-[A-Z]{3})?$/i.test(ray) ? ray : 'unknown'}).`);
        }
        if (respUrl.origin === origin && response.status() === 429 && !limited) {
          limited = true;
          try {
            requests.browserRateLimit(retryAfter(response.headers()['retry-after'] ?? null));
          } catch {
            report('Критична помилка запису cooldown. Перевірте сховище перед відновленням.', 'live', 'error');
            control.abort('storage_blocked');
          }
          report('HTTP 429 · пошук та браузерні запити зупинено', 'http', 'warn');
        }
      });

      page.on('requestfailed', (req) => {
        if (submitted && req.method() === 'POST' && new URL(req.url()).origin === origin) control.abort('submission_network_failure');
      });

      stageStart = performance.now();
      await page.goto(formUrl, { waitUntil: 'domcontentloaded' });
      await page.locator('#gunSekmeleri').waitFor();
      const pageNavMs = performance.now() - stageStart;
      metrics.timing('page_navigation_ms', pageNavMs);
      pageLoadedPerf = performance.now();

      const prepared = await fillLive(page, job, slot, measure);
      if (challengeFailed || limited) {
        endReason = challengeFailed ? 'challenge_failed' : 'http_429';
        recordAttemptOutcome(endReason);
        throw Error(endReason);
      }
      if (prepared !== 'READY') {
        recordAttemptOutcome('slot_disappeared');
        report(`SLOT_DISAPPEARED before_submission reason=${prepared}`, 'live', 'warn');
        await browser.close();
        browser = undefined;
        if (challengeFailed || limited || submitted) throw Error('Результат потребує перевірки');
        attempt.state('CANCELLED');
        started = false;
        if (await yes('Дата або місце зникли до надсилання. Відновити пошук?')) {
          report('SEARCH_RESUME user_confirmed');
          attempt.clear();
          lastStatus = '';
          continue;
        }
        endReason = 'slot_disappeared';
        return;
      }

      if (attemptDetectedPerf !== undefined) {
        const formReadyMs = performance.now() - attemptDetectedPerf;
        metrics.timing('detection_to_form_ready_ms', formReadyMs, { date: job.date });
        logger.info('browser', `Форму заповнено та перевірено за ${formatDuration(formReadyMs)} (браузер: ${formatDuration(browserStartupMs)}, сторінка: ${formatDuration(pageNavMs)}).`);
      }

      if ((await turnstileState(page)) === 'RESPONSE_PRESENT') {
        markTurnstileReady();
      }

      attempt.state('AWAITING_CONFIRMATION');
      ready = true;
      report('AWAITING_CONFIRMATION · перевірте форму, правила і митний пункт. Надсилання підтвердіть у браузері.');
      let previous = '';
      let errorShown = false;
      let formErrorShown = false;
      let lastHoldEvidence = 0;

      while (!signal.aborted && !page.isClosed() && !limited) {
        if (challengeFailed) break;
        if (slotLostOnSubmit && !held) {
          ready = false;
          submitted = false;
          recordAttemptOutcome('slot_disappeared');
          report(`SLOT_DISAPPEARED on_submission reason=${slotLostOnSubmit}`, 'live', 'warn');
          await browser.close();
          browser = undefined;
          if (challengeFailed || limited) throw Error('Результат потребує перевірки');
          attempt.state('CANCELLED');
          started = false;
          if (await yes('Місце стало недоступним під час надсилання. Відновити пошук?')) {
            report('SEARCH_RESUME user_confirmed');
            attempt.clear();
            lastStatus = '';
            continue search;
          }
          endReason = 'slot_disappeared';
          return;
        }
        if (!clientSuccess && (await turnstileState(page)) === 'RESPONSE_PRESENT') {
          markTurnstileReady();
        }
        const challengeText = page.locator('#formHata');
        if (await challengeText.isVisible()) {
          const challengeCode = challengeTextFailure(await challengeText.innerText());
          if (challengeCode) {
            rejectChallenge(challengeCode, submitted ? 'server_rejected' : 'client_error');
            break;
          }
        }
        const state = await observe(page);
        if (!submitted && (await page.locator('#viewForm').isVisible())) {
          const chosen = page.locator(`#slotIzgara .slot[data-dakika="${slot.baslangicDakika}"]`);
          if ((await chosen.count()) === 1 && (await chosen.isDisabled()) && !submitted) {
            ready = false;
            recordAttemptOutcome('slot_disappeared');
            report('SLOT_DISAPPEARED before_submission', 'live', 'warn');
            await browser.close();
            browser = undefined;
            if (challengeFailed || limited || submitted) throw Error('Результат потребує перевірки');
            attempt.state('CANCELLED');
            started = false;
            if (await yes('Місце стало недоступним до надсилання. Відновити пошук?')) {
              report('SEARCH_RESUME user_confirmed');
              attempt.clear();
              lastStatus = '';
              continue search;
            }
            endReason = 'slot_disappeared';
            return;
          }
        }
        if (submitted && (state.state === 'BOOKED' || state.state === 'EXPIRED')) {
          attempt.state(state.state);
          started = false;
          held = false;
          ready = false;
          const totalMs = recordAttemptOutcome(state.state.toLowerCase());
          const durationSuffix = totalMs !== undefined ? ` (усього: ${formatDuration(totalMs)})` : '';
          if (state.state === 'BOOKED') {
            const summary = await page.locator('#onayOzet').innerText();
            const number = summary.match(/номер запису\s*[:№]?\s*([\w-]+)/iu);
            const bookingSuffix = number ? ` · Номер запису: ${number[1]}` : '';
            report(`${state.state} ${job.date} ${label}${bookingSuffix}${durationSuffix}`);
            if (number) console.log('Номер запису', number[1]);
            await ask('Перегляньте результат у браузері. Enter для завершення.');
          } else {
            report(`${state.state} ${job.date} ${label}${durationSuffix}`);
          }
          endReason = state.state.toLowerCase();
          return;
        }
        if (submitted && state.state === 'HOLD_ACTIVE') {
          lastHoldEvidence = Date.now();
          if (!held) {
            held = true;
            attempt.state('HOLD_ACTIVE');
            report(`HOLD_ACTIVE · слот закріплено на ${state.remaining} — перевірте WhatsApp на основному телефоні та введіть код у браузері.`);
            stdout.write('\x07');
          }
          if (previous !== state.remaining) {
            previous = state.remaining;
            console.log('Залишок утримання', previous);
          }
          if (state.error && !errorShown) {
            console.log('Перевірте помилку коду в офіційній формі. Виправте код у браузері.');
            verifyAt = 0;
            attempt.state('HOLD_ACTIVE');
          }
          errorShown = state.error;
        }
        const formError = await page.locator('#formHata').isVisible();
        if (formError && !formErrorShown) {
          console.log('Сайт показав помилку у формі. Перевірте документ і поля в браузері. Після надсилання перевірте результат у «Мої записи».');
        }
        formErrorShown = formError;
        if ((submitted && !held && Date.now() - submittedAt > 60000) || (verifyAt && Date.now() - verifyAt > 60000) || (held && Date.now() - lastHoldEvidence > 60000)) {
          break;
        }
        await wait(500, signal);
      }
      endReason = challengeFailed ? 'challenge_failed' : limited ? 'http_429' : page.isClosed() ? 'browser_closed' : 'confirmation_timeout';
      recordAttemptOutcome(endReason);
      throw Error('Результат невідомий');
    }
  } catch (error) {
    if (!signal.aborted || !['ctrl_c', 'sigterm'].includes(signal.reason)) throw error;
  } finally {
    try {
      const reason = signal.aborted ? String(signal.reason) : endReason;
      recordAttemptOutcome(reason === 'ctrl_c' || reason === 'sigterm' ? 'cancelled' : reason);
      const explanations: Record<string, string> = {
        ctrl_c: 'Зупинено користувачем (Ctrl+C).',
        sigterm: 'Отримано сигнал завершення процесу.',
        date_range_expired: 'Вибраний діапазон минув за часом Туреччини.',
        search_declined: 'Пошук не підтверджено.',
        previous_attempt_unresolved: 'Попередню спробу потрібно розглянути окремо.',
        monitoring_suspended: 'Потрібне ручне відновлення моніторингу.',
        storage_blocked: 'Сховище заблоковане.',
        challenge_failed: 'Захисна перевірка завершилася помилкою.',
        http_429: 'Сервіс обмежив запити.',
        slot_disappeared: 'Місце стало недоступним.',
        browser_closed: 'Вікно браузера закрите.',
        browser_crash: 'Браузер аварійно завершився.',
        submission_network_failure: 'Мережева помилка під час надсилання.',
        confirmation_timeout: 'Минув час очікування підтвердження.',
        booked: 'Бронювання підтверджене.',
        expired: 'Час утримання минув.',
        error: 'Виконання перервано помилкою.',
      };
      report('WAIT_ENDED reason=' + reason + ' · ' + (explanations[reason] ?? reason));

      if (started) {
        attempt?.state('UNKNOWN');
        report('UNKNOWN · перед наступною спробою перевірте «Мої записи».', 'live', 'warn');
      }
    } finally {
      try {
        await browser?.close();
      } finally {
        db?.close();
        storage.close();
        rl.close();
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', terminate);
      }
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.platform === 'win32' && stdout.isTTY && process.env.SystemRoot) {
    const cp = spawnSync(join(process.env.SystemRoot, 'System32', 'chcp.com'), ['65001'], { stdio: 'inherit' });
    if (cp.status !== 0) console.error('UTF-8: chcp 65001');
  }
  main().catch((e) => {
    console.error(String(e?.message).includes('збирач') ? e.message : 'Live CLI зупинено. Перевірте стан сховища, поля та офіційну форму.');
    process.exitCode = 1;
  });
}
