import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Interface } from 'node:readline/promises';
import { chromium, type Browser, type Page } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../cli/live-cli.js';
import { buildReport, filterMetrics, readMetrics } from '../cli/metrics-report.js';
import { createMockServer, type MockServerHandle } from '../mock_site/server.js';
import { TURNSTILE_TEST_KEYS, type TurnstileMode } from '../mock_site/turnstile.js';
import { Attempt } from '../src/booking/live.js';
import type { MetricRecord } from '../src/metrics.js';

const handles: MockServerHandle[] = [];
const tempDirs: string[] = [];
const browsers: Browser[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (browsers.length) {
    const b = browsers.pop()!;
    await b.close().catch(() => {});
  }
  while (handles.length) {
    const h = handles.pop()!;
    await h.stop().catch(() => {});
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDir(prefix = 'live-mock-e2e-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTerminal(answers: string[]): () => Interface {
  const queue = [...answers];
  return () =>
    Object.assign(new EventEmitter(), {
      question: async () => queue.shift() ?? '',
      close() {},
    }) as unknown as Interface;
}

function buildTurnstileStubScript(options: { blockMode?: 'client' | 'server' } = {}): string {
  const blockMode = options.blockMode ?? 'client';
  return `
    window.turnstile = {
      render(container, opts) {
        const el = typeof container === 'string' ? document.querySelector(container) : container;
        if (!el) return 'w-missing';
        el.innerHTML = '';
        const sitekey = opts && opts.sitekey ? String(opts.sitekey) : '';
        if (sitekey === '${TURNSTILE_TEST_KEYS.test_block.siteKey}' && '${blockMode}' === 'client') {
          setTimeout(() => {
            if (opts && typeof opts['error-callback'] === 'function') {
              opts['error-callback']('600010');
            }
          }, 15);
          return 'w-block-client';
        }
        const token =
          sitekey === '${TURNSTILE_TEST_KEYS.test_pass.siteKey}'
            ? 'XXXX.DUMMY.TOKEN.XXXX'
            : sitekey === '${TURNSTILE_TEST_KEYS.test_block.siteKey}'
              ? 'XXXX.BLOCK.TOKEN.XXXX'
              : 'CUSTOM.VALID.TOKEN';
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = 'cf-turnstile-response';
        input.value = token;
        el.appendChild(input);
        setTimeout(() => {
          if (opts && typeof opts.callback === 'function') {
            opts.callback(token);
          }
        }, 15);
        return 'w-ok';
      },
      reset(id) {
        void id;
      }
    };
  `;
}

function createTurnstileSiteverifyFetch(seenSecrets: string[] = []): typeof fetch {
  return async (_input, init) => {
    const params = new URLSearchParams(String(init?.body ?? ''));
    const secret = params.get('secret') ?? '';
    seenSecrets.push(secret);
    if (secret === TURNSTILE_TEST_KEYS.test_block.secretKey) {
      return new Response(
        JSON.stringify({
          success: false,
          'error-codes': ['invalid-input-response'],
          hostname: 'localhost',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        success: true,
        action: 'baslat',
        hostname: 'localhost',
        challenge_ts: new Date().toISOString(),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
}

async function launchWithTurnstileStub(options: { blockMode?: 'client' | 'server' } = {}) {
  const browser = await chromium.launch({ headless: true });
  browsers.push(browser);
  const origNewContext = browser.newContext.bind(browser);
  const stubBody = buildTurnstileStubScript(options);
  vi.spyOn(browser, 'newContext').mockImplementation(async (ctxOpts) => {
    const ctx = await origNewContext(ctxOpts);
    await ctx.route('https://challenges.cloudflare.com/turnstile/v0/api.js*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript; charset=utf-8',
        body: stubBody,
      });
    });
    return ctx;
  });
  return browser;
}

async function startE2EServer(opts: {
  turnstileMode?: TurnstileMode;
  turnstileSiteKey?: string;
  turnstileSecretKey?: string;
  holdSeconds?: number;
  seenSecrets?: string[];
} = {}) {
  const handle = createMockServer({
    host: '127.0.0.1',
    port: 0,
    turnstileMode: opts.turnstileMode ?? 'off',
    turnstileSiteKey: opts.turnstileSiteKey,
    turnstileSecretKey: opts.turnstileSecretKey,
    turnstileFetch: createTurnstileSiteverifyFetch(opts.seenSecrets),
    holdSeconds: opts.holdSeconds ?? 360,
    fixedOtp: '123456',
  });
  handles.push(handle);
  const url = await handle.start();
  vi.stubEnv('IS_REAL', 'false');
  vi.stubEnv('MOCK_BASE_URL', url);
  vi.stubEnv('PERIOD_POLL_INTERVAL_SECONDS', '1');
  vi.stubEnv('REQUEST_DELAY_MS', '0');
  vi.stubEnv('RESPECT_RETRY_AFTER', 'false');
  return { handle, url };
}

function readMetricsJsonl(dir: string): MetricRecord[] {
  return readMetrics(join(dir, 'logs', 'metrics.jsonl'));
}

function getActivePage(browser: Browser): Page {
  const page = browser.contexts()[0]?.pages()[0];
  if (!page) throw new Error('Active page not found');
  return page;
}

describe('booking:live E2E проти mock_site (stage-5)', () => {
  it('проходить повний цикл BOOKED з Turnstile Always Passes (test_pass), записує логи та всі метрики етапів', async () => {
    const dir = createTempDir();
    const seenSecrets: string[] = [];
    const { handle } = await startE2EServer({ turnstileMode: 'test_pass', seenSecrets });
    const day1 = handle.state.getWindowDates()[1];

    const browser = await launchWithTurnstileStub();
    let driver: Promise<void> = Promise.resolve();
    const origLog = console.log;
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      origLog(...args);
      const msg = args[0];
      if (typeof msg !== 'string') return;
      if (msg.startsWith('AWAITING_CONFIRMATION')) {
        driver = (async () => {
          const page = getActivePage(browser);
          await page.waitForFunction(
            () => (document.querySelector<HTMLInputElement>('[name="cf-turnstile-response"]')?.value.length ?? 0) > 0,
          );
          await page.locator('#inUyari').check();
          await page.locator('#btnGonder').click();
          await page.locator('#kapiOnay').waitFor({ state: 'visible' });
          await page.locator('#inKapiOnay').check();
          await page.locator('#btnKapiEvet').click();
        })();
      } else if (msg.startsWith('HOLD_ACTIVE')) {
        driver = driver.then(async () => {
          const page = getActivePage(browser);
          await page.locator('#viewOtp').waitFor({ state: 'visible' });
          // First test invalid OTP handling, then valid OTP
          await page.locator('#inKod').fill('000000');
          await page.locator('#btnDogrula').click();
          await page.locator('#otpHata').waitFor({ state: 'visible' });
          await page.locator('#inKod').fill('123456');
          await page.locator('#btnDogrula').click();
        });
      }
    });

    const answers = [day1, '15:00', '18:00', 'AA1234BB', 'y', 'AA5678XX', 'y', '1', '26TR000001', '5', '2', 'UA', '671234567', 'y', ''];
    await main(dir, async () => browser, makeTerminal(answers));
    await driver;
    logSpy.mockRestore();

    expect(handle.state.getBookings()).toHaveLength(1);
    expect(handle.state.getBookings()[0].kod).toMatch(/^HB-\d{8}-\d{4}$/);
    expect(seenSecrets).toContain(TURNSTILE_TEST_KEYS.test_pass.secretKey);
    expect(handle.turnstile.getLastVerify()?.success).toBe(true);

    const db = new DatabaseSync(join(dir, 'data', 'request-state.db'));
    try {
      expect(new Attempt(db).current?.state).toBe('BOOKED');
    } finally {
      db.close();
    }

    const logText = readFileSync(join(dir, 'logs', 'monitor.log'), 'utf8');
    expect(logText).toContain('INITIALIZING');
    expect(logText).toContain('PREPARING_FORM');
    expect(logText).toContain('Form filled and verified in');
    expect(logText).toContain('Turnstile check passed in');
    expect(logText).toContain('AWAITING_CONFIRMATION');
    expect(logText).toContain('SUBMISSION_PENDING');
    expect(logText).toContain('Baslat request completed in');
    expect(logText).toContain('HOLD_ACTIVE');
    expect(logText).toContain('VERIFYING_OTP');
    expect(logText).toContain('Dogrula request completed in');
    expect(logText).toContain('BOOKED');
    expect(logText).toContain('Booking number: HB-');
    expect(logText).toContain('WAIT_ENDED reason=booked');

    const records = readMetricsJsonl(dir);
    expect(records.every((r) => r.mode === 'mock')).toBe(true);
    const names = new Set(records.map((r) => r.name));
    for (const expectedMetric of [
      'detection_to_form_ready_ms',
      'turnstile_ready_ms',
      'baslat_request_ms',
      'otp_verify_ms',
      'booking_attempt_total_ms',
      'booking_attempts_total',
      'turnstile_events_total',
      'http_requests_total',
      'slots_detected_total',
    ]) {
      expect(names.has(expectedMetric)).toBe(true);
    }

    const lastSession = filterMetrics(records, { last: true });
    const report = buildReport(lastSession);
    expect(report.summary.bookingAttempts).toEqual({ total: 1, byOutcome: { booked: 1 } });
    expect(report.summary.turnstileEvents).toEqual({ total: 1, byStageResult: { 'baslat:ready': 1 } });
    expect(report.timingRows.map((r) => r.name)).toEqual(
      expect.arrayContaining([
        'detection_to_form_ready_ms',
        'turnstile_ready_ms',
        'baslat_request_ms',
        'otp_verify_ms',
        'booking_attempt_total_ms',
      ]),
    );
  }, 30000);

  it('фіксує SLOT_DISAPPEARED до надсилання при спалаху слота (flash_slot на 2 с)', async () => {
    const dir = createTempDir();
    const { handle, url } = await startE2EServer({ turnstileMode: 'off' });
    const day1 = handle.state.getWindowDates()[1];

    // Fill all slots then open 15:00 (900) with enough headroom for Chromium startup;
    // once AWAITING_CONFIRMATION is reached, shorten flash_slot to 1s deterministically.
    await fetch(`${url}/admin/api/day/preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: day1, action: 'fill_all' }),
    });
    const flashRes = await fetch(`${url}/admin/api/day/preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: day1, action: 'flash_slot', baslangicDakika: 900, durationSec: 15, kalan: 2 }),
    });
    expect(flashRes.status).toBe(200);

    const browser = await launchWithTurnstileStub();
    let driver: Promise<void> = Promise.resolve();
    const logSpy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      if (typeof msg !== 'string') return;
      if (msg.startsWith('AWAITING_CONFIRMATION')) {
        driver = (async () => {
          const page = getActivePage(browser);
          await fetch(`${url}/admin/api/day/preset`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ date: day1, action: 'flash_slot', baslangicDakika: 900, durationSec: 1, kalan: 2 }),
          });
          await new Promise((r) => setTimeout(r, 1250));
          await page.evaluate(async () => {
            await (window as unknown as { MockRandevu: { refreshAvailability: () => Promise<void> } }).MockRandevu.refreshAvailability();
          });
        })();
      }
    });

    const answers = [day1, '15:00', '16:00', 'AA1234BB', 'n', 'n', '5', '2', 'UA', '671234567', 'y', 'n'];
    await main(dir, async () => browser, makeTerminal(answers));
    await driver;
    logSpy.mockRestore();

    const db = new DatabaseSync(join(dir, 'data', 'request-state.db'));
    try {
      expect(new Attempt(db).current?.state).toBe('CANCELLED');
    } finally {
      db.close();
    }

    const logText = readFileSync(join(dir, 'logs', 'monitor.log'), 'utf8');
    expect(logText).toContain('SLOT_DISAPPEARED before_submission');
    expect(logText).toContain('WAIT_ENDED reason=slot_disappeared');

    const records = readMetricsJsonl(dir);
    expect(records.some((r) => r.name === 'detection_to_form_ready_ms')).toBe(true);
    expect(records.some((r) => r.name === 'booking_attempts_total' && r.tags?.outcome === 'slot_disappeared')).toBe(true);
    expect(records.some((r) => r.name === 'booking_attempt_total_ms' && r.tags?.outcome === 'slot_disappeared')).toBe(true);
  }, 30000);

  it('фіксує SLOT_DISAPPEARED при HTTP 409 slot_full на запиті Baslat після завершення спалаху', async () => {
    const dir = createTempDir();
    const { handle, url } = await startE2EServer({ turnstileMode: 'off' });
    const day1 = handle.state.getWindowDates()[1];

    await fetch(`${url}/admin/api/day/preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: day1, action: 'fill_all' }),
    });
    await fetch(`${url}/admin/api/day/preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: day1, action: 'flash_slot', baslangicDakika: 900, durationSec: 15, kalan: 1 }),
    });

    const browser = await launchWithTurnstileStub();
    let driver: Promise<void> = Promise.resolve();
    const logSpy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      if (typeof msg !== 'string') return;
      if (msg.startsWith('AWAITING_CONFIRMATION')) {
        driver = (async () => {
          const page = getActivePage(browser);
          // Shorten flash deterministically after form is ready, wait for expiry without refreshing DOM, then submit
          await fetch(`${url}/admin/api/day/preset`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ date: day1, action: 'flash_slot', baslangicDakika: 900, durationSec: 1, kalan: 1 }),
          });
          await new Promise((r) => setTimeout(r, 1250));
          await page.locator('#inUyari').check();
          await page.locator('#btnGonder').click();
          await page.locator('#kapiOnay').waitFor({ state: 'visible' });
          await page.locator('#inKapiOnay').check();
          await page.locator('#btnKapiEvet').click();
        })();
      }
    });

    const answers = [day1, '15:00', '16:00', 'AA1234BB', 'n', 'n', '5', '2', 'UA', '671234567', 'y', 'n'];
    await main(dir, async () => browser, makeTerminal(answers));
    await driver;
    logSpy.mockRestore();

    const db = new DatabaseSync(join(dir, 'data', 'request-state.db'));
    try {
      expect(new Attempt(db).current?.state).toBe('CANCELLED');
    } finally {
      db.close();
    }

    const logText = readFileSync(join(dir, 'logs', 'monitor.log'), 'utf8');
    expect(logText).toContain('SLOT_DISAPPEARED on_submission reason=slot_full');
    expect(logText).toContain('WAIT_ENDED reason=slot_disappeared');

    const records = readMetricsJsonl(dir);
    expect(records.some((r) => r.name === 'baslat_request_ms' && r.tags?.status === 409)).toBe(true);
    expect(records.some((r) => r.name === 'booking_attempts_total' && r.tags?.outcome === 'slot_disappeared')).toBe(true);
  }, 30000);

  it('фіксує CHALLENGE_FAILED при клієнтській відмові Turnstile (Always Blocks)', async () => {
    const dir = createTempDir();
    const { handle } = await startE2EServer({ turnstileMode: 'test_block' });
    const day1 = handle.state.getWindowDates()[1];

    const browser = await launchWithTurnstileStub({ blockMode: 'client' });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const answers = [day1, '15:00', '18:00', 'AA1234BB', 'n', 'n', '5', '2', 'UA', '671234567', 'y'];
    await expect(main(dir, async () => browser, makeTerminal(answers))).rejects.toThrow();
    logSpy.mockRestore();

    const logText = readFileSync(join(dir, 'logs', 'monitor.log'), 'utf8');
    expect(logText).toContain('CHALLENGE_FAILED');
    expect(logText).toContain('code=600010');
    expect(logText).toContain('WAIT_ENDED reason=challenge_failed');

    const records = readMetricsJsonl(dir);
    expect(
      records.some((r) => r.name === 'turnstile_events_total' && r.tags?.stage === 'baslat' && r.tags?.result === 'client_error'),
    ).toBe(true);
    expect(records.some((r) => r.name === 'booking_attempts_total' && r.tags?.outcome === 'challenge_failed')).toBe(true);
    expect(records.some((r) => r.name === 'booking_attempt_total_ms' && r.tags?.outcome === 'challenge_failed')).toBe(true);
  }, 30000);

  it('фіксує CHALLENGE_FAILED при серверній відмові siteverify (Always Blocks → captcha_failed)', async () => {
    const dir = createTempDir();
    const { handle } = await startE2EServer({ turnstileMode: 'test_block' });
    const day1 = handle.state.getWindowDates()[1];

    const browser = await launchWithTurnstileStub({ blockMode: 'server' });
    let driver: Promise<void> = Promise.resolve();
    const logSpy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      if (typeof msg !== 'string') return;
      if (msg.startsWith('AWAITING_CONFIRMATION')) {
        driver = (async () => {
          const page = getActivePage(browser);
          await page.waitForFunction(
            () => (document.querySelector<HTMLInputElement>('[name="cf-turnstile-response"]')?.value.length ?? 0) > 0,
          );
          await page.locator('#inUyari').check();
          await page.locator('#btnGonder').click();
          await page.locator('#kapiOnay').waitFor({ state: 'visible' });
          await page.locator('#inKapiOnay').check();
          await page.locator('#btnKapiEvet').click();
        })();
      }
    });

    const answers = [day1, '15:00', '18:00', 'AA1234BB', 'n', 'n', '5', '2', 'UA', '671234567', 'y'];
    await expect(main(dir, async () => browser, makeTerminal(answers))).rejects.toThrow();
    await driver;
    logSpy.mockRestore();

    const logText = readFileSync(join(dir, 'logs', 'monitor.log'), 'utf8');
    expect(logText).toContain('CHALLENGE_FAILED');
    expect(logText).toContain('invalid-input-response');
    expect(logText).toContain('WAIT_ENDED reason=challenge_failed');

    const records = readMetricsJsonl(dir);
    expect(records.some((r) => r.name === 'baslat_request_ms' && r.tags?.status === 400)).toBe(true);
    expect(
      records.some((r) => r.name === 'turnstile_events_total' && r.tags?.stage === 'baslat' && r.tags?.result === 'server_rejected'),
    ).toBe(true);
    expect(records.some((r) => r.name === 'booking_attempts_total' && r.tags?.outcome === 'challenge_failed')).toBe(true);
  }, 30000);

  it('фіксує EXPIRED при вичерпанні таймера утримання OTP (holdSeconds=5) та відновлює слот', async () => {
    const dir = createTempDir();
    const { handle } = await startE2EServer({ turnstileMode: 'off', holdSeconds: 5 });
    const day1 = handle.state.getWindowDates()[1];
    const initialKalan = handle.state.getAvailability(day1).dilimler.find((s) => s.baslangicDakika === 900)!.kalan;

    const browser = await launchWithTurnstileStub();
    let driver: Promise<void> = Promise.resolve();
    const logSpy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      if (typeof msg !== 'string') return;
      if (msg.startsWith('AWAITING_CONFIRMATION')) {
        driver = (async () => {
          const page = getActivePage(browser);
          await page.locator('#inUyari').check();
          await page.locator('#btnGonder').click();
          await page.locator('#kapiOnay').waitFor({ state: 'visible' });
          await page.locator('#inKapiOnay').check();
          await page.locator('#btnKapiEvet').click();
        })();
      }
    });

    const answers = [day1, '15:00', '18:00', 'AA1234BB', 'n', 'n', '5', '2', 'UA', '671234567', 'y'];
    await main(dir, async () => browser, makeTerminal(answers));
    await driver;
    logSpy.mockRestore();

    const db = new DatabaseSync(join(dir, 'data', 'request-state.db'));
    try {
      expect(new Attempt(db).current?.state).toBe('EXPIRED');
    } finally {
      db.close();
    }

    const restoredKalan = handle.state.getAvailability(day1).dilimler.find((s) => s.baslangicDakika === 900)!.kalan;
    expect(restoredKalan).toBe(initialKalan);

    const logText = readFileSync(join(dir, 'logs', 'monitor.log'), 'utf8');
    expect(logText).toContain('HOLD_ACTIVE');
    expect(logText).toContain('EXPIRED');
    expect(logText).toContain('WAIT_ENDED reason=expired');

    const records = readMetricsJsonl(dir);
    expect(records.some((r) => r.name === 'detection_to_form_ready_ms')).toBe(true);
    expect(records.some((r) => r.name === 'turnstile_ready_ms')).toBe(true);
    expect(records.some((r) => r.name === 'baslat_request_ms' && r.tags?.status === 200)).toBe(true);
    expect(records.some((r) => r.name === 'booking_attempts_total' && r.tags?.outcome === 'expired')).toBe(true);
    expect(records.some((r) => r.name === 'booking_attempt_total_ms' && r.tags?.outcome === 'expired')).toBe(true);
  }, 30000);

  it('підтримує власні ключі Turnstile (custom), /admin/api/* у браузері та спрощену валідацію (relaxed) без витоку секрету', async () => {
    const dir = createTempDir();
    const seenSecrets: string[] = [];
    const customSecret = '0x4CUSTOM_SUPER_SECRET_KEY_VALUE';
    const { handle, url } = await startE2EServer({
      turnstileMode: 'custom',
      turnstileSiteKey: '0x4CUSTOM_TEST_SITE',
      turnstileSecretKey: customSecret,
      seenSecrets,
    });
    const day1 = handle.state.getWindowDates()[1];

    // Switch validation to relaxed via admin API
    const cfgRes = await fetch(`${url}/admin/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ validationEnabled: false }),
    });
    expect(cfgRes.status).toBe(200);

    const browser = await launchWithTurnstileStub();
    let adminApiStatus = 0;
    let driver: Promise<void> = Promise.resolve();
    const logSpy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      if (typeof msg !== 'string') return;
      if (msg.startsWith('AWAITING_CONFIRMATION')) {
        driver = (async () => {
          const page = getActivePage(browser);
          // Verify /admin/api/state works inside Live browser context when IS_REAL=false
          adminApiStatus = await page.evaluate(async () => {
            const res = await fetch('/admin/api/state');
            return res.status;
          });
          await page.waitForFunction(
            () => (document.querySelector<HTMLInputElement>('[name="cf-turnstile-response"]')?.value.length ?? 0) > 0,
          );
          // In relaxed mode, #inUyari is still mandatory, while #kapiOnay dialog is skipped
          await page.locator('#btnGonder').click();
          await page.locator('#formHata').waitFor({ state: 'visible' });
          await page.locator('#inUyari').check();
          await page.locator('#btnGonder').click();
        })();
      } else if (msg.startsWith('HOLD_ACTIVE')) {
        driver = driver.then(async () => {
          const page = getActivePage(browser);
          await page.locator('#viewOtp').waitFor({ state: 'visible' });
          await page.locator('#inKod').fill('123456');
          await page.locator('#btnDogrula').click();
        });
      }
    });

    const answers = [day1, '15:00', '18:00', 'AA1234BB', 'n', 'n', '5', '2', 'UA', '671234567', 'y', ''];
    await main(dir, async () => browser, makeTerminal(answers));
    await driver;
    logSpy.mockRestore();

    expect(adminApiStatus).toBe(200);
    expect(seenSecrets).toContain(customSecret);
    expect(handle.state.getBookings()).toHaveLength(1);

    const logText = readFileSync(join(dir, 'logs', 'monitor.log'), 'utf8');
    const metricsText = readFileSync(join(dir, 'logs', 'metrics.jsonl'), 'utf8');
    expect(logText).not.toContain(customSecret);
    expect(metricsText).not.toContain(customSecret);
    expect(logText).toContain('BOOKED');
  }, 30000);
});
