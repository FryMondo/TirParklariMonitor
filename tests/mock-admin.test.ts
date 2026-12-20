import { afterEach, describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright';
import { createMockServer, type MockServerHandle } from '../mock_site/server.js';
import { MockState } from '../mock_site/state.js';
import { RealDataProxy } from '../mock_site/proxy.js';
import { TURNSTILE_TEST_KEYS, TurnstileService } from '../mock_site/turnstile.js';
import { fetchDate, HttpError } from '../src/http.js';
import { Logger } from '../src/logger.js';
import { classify } from '../src/model.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const handles: MockServerHandle[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (handles.length) {
    const h = handles.pop()!;
    await h.stop();
  }
});

async function startTestServer(opts: Parameters<typeof createMockServer>[0] = {}) {
  const handle = createMockServer({ host: '127.0.0.1', port: 0, ...opts });
  handles.push(handle);
  const url = await handle.start();
  return { handle, url };
}

async function getCsrf(url: string): Promise<string> {
  const pageRes = await fetch(`${url}/randevu/al?park=hamzabeyli&lang=uk`);
  const html = await pageRes.text();
  const match = html.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/);
  if (!match) throw new Error('CSRF token not found');
  return match[1];
}

function makeFakeAvailability(date: string, openMinute = 900, kalan = 3) {
  const dilimler = Array.from({ length: 48 }, (_, idx) => {
    const start = idx * 30;
    const end = start + 30;
    const h1 = String(Math.floor(start / 60)).padStart(2, '0');
    const m1 = String(start % 60).padStart(2, '0');
    const h2 = end === 1440 ? '24' : String(Math.floor(end / 60)).padStart(2, '0');
    const m2 = end === 1440 ? '00' : String(end % 60).padStart(2, '0');
    const isOpen = start === openMinute;
    return {
      baslangicDakika: start,
      baslangic: `${h1}:${m1}`,
      bitis: `${h2}:${m2}`,
      kapasite: 10,
      kalan: isOpen ? kalan : 0,
      acik: isOpen && kalan > 0,
      kapali: false,
    };
  });
  return {
    gun: date,
    dilimDakika: 30 as const,
    gunKapasite: 480,
    gunKalan: kalan,
    gunAlinabilir: kalan,
    gunKapali: false,
    sunucuZamani: `${date}T10:00:00+03:00`,
    dilimler,
  };
}

describe('mock_site admin, proxy, faults and turnstile', () => {
  it('віддає /admin, /js/admin.js, /api/v1/mock/runtime та керує конфігурацією без витоку секретів', async () => {
    const { url } = await startTestServer({
      turnstileSiteKey: '0x4AAAAAA_SITE',
      turnstileSecretKey: '0x4AAAAAA_SECRET_DO_NOT_LEAK',
    });

    const adminPage = await fetch(`${url}/admin`);
    expect(adminPage.status).toBe(200);
    expect(adminPage.headers.get('content-type')).toContain('text/html');
    const adminHtml = await adminPage.text();
    expect(adminHtml).toContain('adminPageBody');

    const adminJs = await fetch(`${url}/js/admin.js`);
    expect(adminJs.status).toBe(200);
    expect(adminJs.headers.get('content-type')).toContain('javascript');

    const rtRes = await fetch(`${url}/api/v1/mock/runtime`);
    expect(rtRes.status).toBe(200);
    const rtText = await rtRes.text();
    expect(rtText).not.toContain('0x4AAAAAA_SECRET_DO_NOT_LEAK');

    const stateRes = await fetch(`${url}/admin/api/state`);
    expect(stateRes.status).toBe(200);
    const stateText = await stateRes.text();
    expect(stateText).not.toContain('0x4AAAAAA_SECRET_DO_NOT_LEAK');
    const stateJson = JSON.parse(stateText) as {
      ok: boolean;
      config: { dataSource: string; validationEnabled: boolean; turnstileMode: string };
      turnstile: { customKeysConfigured: boolean };
    };
    expect(stateJson.ok).toBe(true);
    expect(stateJson.config.dataSource).toBe('mock');
    expect(stateJson.config.validationEnabled).toBe(true);
    expect(stateJson.turnstile.customKeysConfigured).toBe(true);

    const patchOk = await fetch(`${url}/admin/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        validationEnabled: false,
        holdSeconds: 45,
        proxyIntervalSec: 20,
        turnstileMode: 'test_pass',
      }),
    });
    expect(patchOk.status).toBe(200);
    const patchJson = (await patchOk.json()) as {
      config: { validationEnabled: boolean; holdSeconds: number; proxyIntervalSec: number };
      turnstile: { mode: string; siteKey: string };
    };
    expect(patchJson.config.validationEnabled).toBe(false);
    expect(patchJson.config.holdSeconds).toBe(45);
    expect(patchJson.config.proxyIntervalSec).toBe(20);
    expect(patchJson.turnstile.mode).toBe('test_pass');
    expect(patchJson.turnstile.siteKey).toBe(TURNSTILE_TEST_KEYS.test_pass.siteKey);

    const patchBad = await fetch(`${url}/admin/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proxyIntervalSec: 5 }),
    });
    expect(patchBad.status).toBe(400);
  });

  it('підтримує перемикач валідації (strict/relaxed), random OTP, скидання утримання та очищення бронювань', async () => {
    const { handle, url } = await startTestServer();
    const csrf = await getCsrf(url);
    const day1 = handle.state.getWindowDates()[1];
    handle.state.setSlot(day1, 900, { kalan: 2, acik: true, kapali: false });

    // Strict mode rejects empty tractor
    const strictFail = await fetch(`${url}/randevu/al?handler=Baslat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        RequestVerificationToken: csrf,
        'X-Turnstile': 'mock-local-token',
      },
      body: JSON.stringify({ gun: day1, dilimBaslangicDakika: 900 }),
    });
    expect(strictFail.status).toBe(400);

    // Switch to relaxed + random OTP
    await fetch(`${url}/admin/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ validationEnabled: false, otpMode: 'random' }),
    });

    // Even in relaxed mode, uyarilarOnaylandi=false must be rejected
    const relaxedMissingUyari = await fetch(`${url}/randevu/al?handler=Baslat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        RequestVerificationToken: csrf,
        'X-Turnstile': 'mock-local-token',
      },
      body: JSON.stringify({ gun: day1, dilimBaslangicDakika: 900, uyarilarOnaylandi: false }),
    });
    expect(relaxedMissingUyari.status).toBe(400);
    expect(((await relaxedMissingUyari.json()) as { alan?: string }).alan).toBe('inUyari');

    const relaxedOk = await fetch(`${url}/randevu/al?handler=Baslat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        RequestVerificationToken: csrf,
        'X-Turnstile': 'mock-local-token',
      },
      body: JSON.stringify({ gun: day1, dilimBaslangicDakika: 900, uyarilarOnaylandi: true }),
    });
    expect(relaxedOk.status).toBe(200);
    const { otpId } = (await relaxedOk.json()) as { otpId: string };

    const adminState1 = (await (await fetch(`${url}/admin/api/state`)).json()) as {
      holds: Array<{ otpId: string; otpCode: string }>;
    };
    const hold = adminState1.holds.find((h) => h.otpId === otpId)!;
    expect(hold.otpCode).toMatch(/^\d{6}$/);

    // Release hold via DELETE /admin/api/holds/:otpId
    const delHold = await fetch(`${url}/admin/api/holds/${encodeURIComponent(otpId)}`, {
      method: 'DELETE',
    });
    expect(delHold.status).toBe(200);
    expect(handle.state.getAvailability(day1).dilimler.find((s) => s.baslangicDakika === 900)!.kalan).toBe(2);

    // Create new hold and verify with generated OTP, then clear bookings
    const relaxedOk2 = await fetch(`${url}/randevu/al?handler=Baslat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        RequestVerificationToken: csrf,
        'X-Turnstile': 'mock-local-token',
      },
      body: JSON.stringify({ gun: day1, dilimBaslangicDakika: 900, uyarilarOnaylandi: true }),
    });
    const { otpId: otpId2 } = (await relaxedOk2.json()) as { otpId: string };
    const adminState2 = (await (await fetch(`${url}/admin/api/state`)).json()) as {
      holds: Array<{ otpId: string; otpCode: string }>;
    };
    const otpCode2 = adminState2.holds.find((h) => h.otpId === otpId2)!.otpCode;

    const verifyRes = await fetch(`${url}/randevu/al?handler=Dogrula`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', RequestVerificationToken: csrf },
      body: JSON.stringify({ otpId: otpId2, kod: otpCode2 }),
    });
    expect(verifyRes.status).toBe(200);
    expect(handle.state.getBookings()).toHaveLength(1);

    const clearRes = await fetch(`${url}/admin/api/bookings`, { method: 'DELETE' });
    expect(clearRes.status).toBe(200);
    expect(((await clearRes.json()) as { cleared: number }).cleared).toBe(1);
    expect(handle.state.getBookings()).toHaveLength(0);
  });

  it('керує слотами (включно з UNKNOWN), пресетами дня та спалахом слота на N секунд', async () => {
    let clockMs = Date.parse('2026-12-16T10:00:00+03:00');
    const now = () => new Date(clockMs);
    const state = new MockState({ now });
    const { url } = await startTestServer({ state, now });
    const day1 = state.getWindowDates()[1];

    // Set UNKNOWN state (kalan > 0, acik = false)
    const unknownRes = await fetch(`${url}/admin/api/slot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: day1, baslangicDakika: 900, kalan: 3, acik: false, kapali: false }),
    });
    expect(unknownRes.status).toBe(200);
    const slot900 = state.getAvailability(day1).dilimler.find((s) => s.baslangicDakika === 900)!;
    expect(classify(slot900)).toBe('UNKNOWN');

    // fill_all preset
    await fetch(`${url}/admin/api/day/preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: day1, action: 'fill_all' }),
    });
    expect(state.getAvailability(day1).gunAlinabilir).toBe(0);

    // random_open preset
    await fetch(`${url}/admin/api/day/preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: day1, action: 'random_open', count: 3 }),
    });
    const openCount = state.getAvailability(day1).dilimler.filter((s) => classify(s) === 'AVAILABLE').length;
    expect(openCount).toBe(3);

    // fill_all then flash_slot for 5 seconds
    await fetch(`${url}/admin/api/day/preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: day1, action: 'fill_all' }),
    });
    const flashRes = await fetch(`${url}/admin/api/day/preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: day1, action: 'flash_slot', baslangicDakika: 900, durationSec: 5, kalan: 2 }),
    });
    expect(flashRes.status).toBe(200);
    expect(state.getAvailability(day1).dilimler.find((s) => s.baslangicDakika === 900)!.kalan).toBe(2);

    // Advance fake clock 6s -> slot reverts to 0
    clockMs += 6000;
    const afterFlash = state.getAvailability(day1).dilimler.find((s) => s.baslangicDakika === 900)!;
    expect(afterFlash.kalan).toBe(0);
    expect(afterFlash.acik).toBe(false);
  });

  it('кешує реальні дані в RealDataProxy, робить знімок у Mock і бронює локально в режимі proxy', async () => {
    let clockMs = Date.parse('2026-12-16T10:00:00+03:00');
    const now = () => new Date(clockMs);
    let upstreamCalls = 0;
    let upstreamKalan = 4;

    const proxyFetch: typeof fetch = async (input) => {
      upstreamCalls += 1;
      const u = new URL(String(input));
      const gun = u.searchParams.get('gun') ?? '2026-12-17';
      return new Response(JSON.stringify(makeFakeAvailability(gun, 900, upstreamKalan)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const proxy = new RealDataProxy({ intervalSec: 15, fetchImpl: proxyFetch, now });
    const state = new MockState({ now, seed: 'empty' });
    const { url } = await startTestServer({ state, proxy, now });
    const day1 = state.getWindowDates()[1];

    // Switch to proxy mode
    await fetch(`${url}/admin/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dataSource: 'proxy' }),
    });

    // 1st + 2nd call within 15s TTL -> only 1 upstream call
    const res1 = await (await fetch(`${url}/api/v1/randevu/musaitlik/hamzabeyli?gun=${day1}`)).json();
    const res2 = await (await fetch(`${url}/api/v1/randevu/musaitlik/hamzabeyli?gun=${day1}`)).json();
    expect(res1.gunAlinabilir).toBe(4);
    expect(res2.gunAlinabilir).toBe(4);
    expect(upstreamCalls).toBe(1);

    // Local booking in proxy mode works locally without upstream POST
    const csrf = await getCsrf(url);
    await fetch(`${url}/admin/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ validationEnabled: false }),
    });
    const holdRes = await fetch(`${url}/randevu/al?handler=Baslat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        RequestVerificationToken: csrf,
        'X-Turnstile': 'mock-local-token',
      },
      body: JSON.stringify({ gun: day1, dilimBaslangicDakika: 900, uyarilarOnaylandi: true }),
    });
    expect(holdRes.status).toBe(200);
    const afterLocalHold = await (await fetch(`${url}/api/v1/randevu/musaitlik/hamzabeyli?gun=${day1}`)).json();
    expect(afterLocalHold.gunAlinabilir).toBe(3);

    // Advance past TTL (16s) -> upstream called again
    clockMs += 16_000;
    upstreamKalan = 2;
    const res3 = await (await fetch(`${url}/api/v1/randevu/musaitlik/hamzabeyli?gun=${day1}`)).json();
    expect(res3.gunAlinabilir).toBe(1); // 2 upstream minus 1 local external hold
    expect(upstreamCalls).toBe(2);

    // Snapshot into Mock
    const snapRes = await fetch(`${url}/admin/api/proxy/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dates: [day1] }),
    });
    expect(snapRes.status).toBe(200);
    expect(state.getAvailability(day1).gunAlinabilir).toBe(2);
  });

  it('симулює збої (429 / 503 / HTML / затримка) для fetchDate(), не блокуючи /admin/api/*', async () => {
    const { handle, url } = await startTestServer();
    const day1 = handle.state.getWindowDates()[1];

    vi.stubEnv('IS_REAL', 'false');
    vi.stubEnv('MOCK_BASE_URL', url);

    const setFault = async (faultMode: string, faultDelayMs = 0) => {
      const res = await fetch(`${url}/admin/api/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ faultMode, faultDelayMs }),
      });
      expect(res.status).toBe(200);
    };

    // 429
    await setFault('http_429');
    await expect(fetchDate(day1, 2000, new AbortController().signal)).rejects.toMatchObject({
      kind: 'rate_limit',
      status: 429,
    } satisfies Partial<HttpError>);
    expect((await fetch(`${url}/admin/api/state`)).status).toBe(200);

    // 503
    await setFault('http_503');
    await expect(fetchDate(day1, 2000, new AbortController().signal)).rejects.toMatchObject({
      kind: 'server',
      status: 503,
    } satisfies Partial<HttpError>);

    // HTML
    await setFault('html_response');
    await expect(fetchDate(day1, 2000, new AbortController().signal)).rejects.toMatchObject({
      kind: 'html',
    } satisfies Partial<HttpError>);

    // Delay
    await setFault('delay', 120);
    const t0 = performance.now();
    const delayed = await fetchDate(day1, 2000, new AbortController().signal);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(90);
    expect(delayed.gun).toBe(day1);
  });

  it('підтримує всі 5 режимів Turnstile та серверну перевірку siteverify', async () => {
    const seenBodies: URLSearchParams[] = [];
    const tsFetch: typeof fetch = async (_input, init) => {
      const params = new URLSearchParams(String(init?.body ?? ''));
      seenBodies.push(params);
      const secret = params.get('secret');
      const token = params.get('response');
      if (secret === TURNSTILE_TEST_KEYS.test_block.secretKey) {
        return new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (secret === 'custom-secret') {
        const action = token === 'wrong-action-token' ? 'other' : 'baslat';
        return new Response(
          JSON.stringify({
            success: true,
            action,
            hostname: 'localhost',
            challenge_ts: '2026-12-16T20:00:00Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ success: true, hostname: 'example.com', challenge_ts: '2026-12-16T20:00:00Z' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const turnstile = new TurnstileService({
      customSiteKey: 'custom-site',
      customSecretKey: 'custom-secret',
      fetchImpl: tsFetch,
    });
    const { handle, url } = await startTestServer({ turnstile });
    const csrf = await getCsrf(url);
    const day1 = handle.state.getWindowDates()[1];
    handle.state.setSlot(day1, 900, { kalan: 5, acik: true, kapali: false });
    await fetch(`${url}/admin/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ validationEnabled: false }),
    });

    const postBaslat = (token: string) =>
      fetch(`${url}/randevu/al?handler=Baslat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          RequestVerificationToken: csrf,
          'X-Turnstile': token,
        },
        body: JSON.stringify({ gun: day1, dilimBaslangicDakika: 900, uyarilarOnaylandi: true }),
      });

    // 1. off
    expect((await postBaslat('mock-local-token')).status).toBe(200);

    // 2. test_pass
    turnstile.setMode('test_pass');
    expect((await postBaslat('XXXX.DUMMY.TOKEN.XXXX')).status).toBe(200);
    expect(seenBodies.at(-1)?.get('secret')).toBe(TURNSTILE_TEST_KEYS.test_pass.secretKey);

    // 3. test_block
    turnstile.setMode('test_block');
    const blockedRes = await postBaslat('XXXX.DUMMY.TOKEN.XXXX');
    expect(blockedRes.status).toBe(400);
    expect(((await blockedRes.json()) as { hata: string }).hata).toBe('captcha_failed');

    // 4. test_interactive
    turnstile.setMode('test_interactive');
    expect((await postBaslat('XXXX.DUMMY.TOKEN.XXXX')).status).toBe(200);

    // 5. custom (valid action vs mismatched action)
    turnstile.setMode('custom');
    expect((await postBaslat('valid-custom-token')).status).toBe(200);
    const mismatchRes = await postBaslat('wrong-action-token');
    expect(mismatchRes.status).toBe(400);

    const adminJson = (await (await fetch(`${url}/admin/api/state`)).json()) as {
      lastSiteverify: { success: boolean; errorCodes: string[]; mode: string } | null;
    };
    expect(adminJson.lastSiteverify).toMatchObject({
      mode: 'custom',
      success: false,
      errorCodes: ['action-mismatch'],
    });

    // Custom without keys
    const noKeys = new TurnstileService({ initialMode: 'custom' });
    const noKeysRes = await noKeys.verify('tok');
    expect(noKeysRes.success).toBe(false);
    expect(noKeysRes.errorCodes).toContain('missing-custom-keys');
  });

  it('розгортає err.cause у RealDataProxy і не логує зміни минулих слотів', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mock-proxy-cause-'));
    try {
      const logger = new Logger({ dir, level: 'info' });
      const tlsProxy = new RealDataProxy({
        fetchImpl: async () => {
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('unable to verify the first certificate'), {
              code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
            }),
          });
        },
        logger,
      });
      await expect(tlsProxy.getAvailability('2026-12-18')).rejects.toThrow(
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE: unable to verify the first certificate',
      );
      expect(tlsProxy.getStatus().lastError).toContain('UNABLE_TO_VERIFY_LEAF_SIGNATURE');

      const timeoutProxy = new RealDataProxy({
        timeoutMs: 2000,
        fetchImpl: async () => {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        },
        logger,
      });
      await expect(timeoutProxy.getAvailability('2026-12-18')).rejects.toThrow('Request timeout after 2s');

      // Past slot rejection returns 409 without logging
      const now = new Date('2026-12-16T10:00:00+03:00'); // 600 min
      const { url } = await startTestServer({ now: () => now, logger });
      const day0 = '2026-12-16';
      const beforeLog = readFileSync(join(dir, 'monitor.log'), 'utf8');
      const pastSlotRes = await fetch(`${url}/admin/api/slot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: day0, baslangicDakika: 300, kalan: 2, acik: true, kapali: false }),
      });
      expect(pastSlotRes.status).toBe(409);
      expect(((await pastSlotRes.json()) as { hata: string }).hata).toBe('slot_expired');
      const afterLog = readFileSync(join(dir, 'monitor.log'), 'utf8');
      expect(afterLog).toBe(beforeLog);

      const pastFlashRes = await fetch(`${url}/admin/api/day/preset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: day0, action: 'flash_slot', baslangicDakika: 300, durationSec: 5, kalan: 2 }),
      });
      expect(pastFlashRes.status).toBe(400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('працює у Playwright: очищена головна сторінка, вкладки /admin, минулі слоти disabled, обовʼязковий #inUyari', async () => {
    const fixedNow = new Date('2026-12-16T10:00:00+03:00'); // 600 min (10:00 TR)
    const { handle, url } = await startTestServer({ now: () => fixedNow });
    const day0 = handle.state.getWindowDates()[0];
    handle.state.setSlot(day0, 1410, { kalan: 0, acik: false, kapali: false });

    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(`${url}/randevu/al?park=hamzabeyli&lang=uk`, { waitUntil: 'domcontentloaded' });
      await page.locator('#slotIzgara .slot').first().waitFor();

      // Main page cleanup assertions
      expect(await page.locator('#btnAdminDrawer').count()).toBe(0);
      expect(await page.locator('#adminDrawer').count()).toBe(0);
      expect(await page.locator('#langMenu').count()).toBe(0);
      expect(await page.locator('#countrySearch').count()).toBe(0);
      expect(await page.locator('#kanalSms').count()).toBe(0);
      expect(await page.locator('.brand-badge').count()).toBe(0);

      // Open fullscreen /admin with 6 accessible tabs
      const adminPage = await browser.newPage();
      adminPage.setDefaultTimeout(5000);
      await adminPage.goto(`${url}/admin`, { waitUntil: 'domcontentloaded' });
      expect(await adminPage.locator('#adminTabs [role="tab"]').count()).toBe(6);

      // Switch to Tab 2: Slots
      await adminPage.locator('[data-admin-tab="slots"]').click();
      await adminPage.locator('#admin-panel-slots .admin-slot-grid').waitFor({ state: 'visible' });
      expect(await adminPage.locator('#admDaysCount').count()).toBe(0);
      expect(await adminPage.locator('.admin-details').count()).toBe(0);

      // Flash fields have explicit labels
      expect(await adminPage.locator('label[for="admFlashSlot"]').innerText()).toBe('Час / інтервал');
      expect(await adminPage.locator('label[for="admFlashSec"]').innerText()).toBe('Тривалість (с)');
      expect(await adminPage.locator('label[for="admFlashKalan"]').innerText()).toBe('Кількість місць');

      // Past slot (05:00 = 300 min <= 600) is disabled with "Час минув"
      const pastBtn = adminPage.locator('#admin-panel-slots .admin-slot-btn[data-slot-min="300"]');
      expect(await pastBtn.isDisabled()).toBe(true);
      expect(await pastBtn.locator('.admin-slot-val').innerText()).toBe('Час минув');

      // Future slot (23:30 = 1410 min) cycles 0 -> 2 -> 5, Shift+click -> 0, then 2
      const futureBtn = adminPage.locator('#admin-panel-slots .admin-slot-btn[data-slot-min="1410"]');
      await futureBtn.click();
      await adminPage.waitForFunction(
        () => document.querySelector('#admin-panel-slots .admin-slot-btn[data-slot-min="1410"] .admin-slot-val')?.textContent === '2 м.',
      );
      await futureBtn.click();
      await adminPage.waitForFunction(
        () => document.querySelector('#admin-panel-slots .admin-slot-btn[data-slot-min="1410"] .admin-slot-val')?.textContent === '5 м.',
      );
      await futureBtn.click({ modifiers: ['Shift'] });
      await adminPage.waitForFunction(
        () => document.querySelector('#admin-panel-slots .admin-slot-btn[data-slot-min="1410"] .admin-slot-val')?.textContent === '0 м.',
      );
      await futureBtn.click();
      await adminPage.waitForFunction(
        () => document.querySelector('#admin-panel-slots .admin-slot-btn[data-slot-min="1410"] .admin-slot-val')?.textContent === '2 м.',
      );

      // Switch to Tab 3: Validation -> relaxed
      await adminPage.locator('[data-admin-tab="validation"]').click();
      await adminPage.locator('input[name="adminValidation"][value="relaxed"]').check();
      await adminPage.waitForFunction(
        () => document.querySelector('#adminFeedback')?.textContent?.includes('Спрощено'),
      );

      // Back on booking page: refresh, select 23:30, verify #inUyari is still mandatory in relaxed mode
      await page.evaluate(async () => {
        await (window as unknown as { MockRandevu: { syncRuntime: () => Promise<void>; refreshAvailability: () => Promise<void> } }).MockRandevu.syncRuntime();
        await (window as unknown as { MockRandevu: { refreshAvailability: () => Promise<void> } }).MockRandevu.refreshAvailability();
      });
      const slotBtn = page.locator('#slotIzgara .slot[data-dakika="1410"]');
      await slotBtn.click();
      expect(await slotBtn.getAttribute('aria-pressed')).toBe('true');

      await page.locator('#btnGonder').click();
      await page.locator('#formHata').waitFor({ state: 'visible' });
      expect(await page.locator('#viewOtp').isVisible()).toBe(false);

      await page.locator('#inUyari').check();
      await page.locator('#btnGonder').click();
      await page.locator('#viewOtp').waitFor({ state: 'visible' });

      // On /admin Tab 6: verify active hold with OTP badge 123456
      await adminPage.locator('[data-admin-tab="holds"]').click();
      await adminPage.locator('#btnAdminRefresh').click();
      await adminPage.locator('#admin-panel-holds .otp-code-badge').waitFor({ state: 'visible' });
      expect(await adminPage.locator('#admin-panel-holds .otp-code-badge').first().innerText()).toBe('123456');

      await adminPage.close();
    } finally {
      await browser.close();
    }
  }, 30000);

  it('при adminDisabled=true повертає 404 на /admin та /admin/api/* і блокує режим proxy', async () => {
    let proxyCalls = 0;
    const proxy = new RealDataProxy({
      fetchImpl: async () => {
        proxyCalls += 1;
        return new Response(JSON.stringify(makeFakeAvailability('2026-12-17')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const state = new MockState({ dataSource: 'proxy' });
    const { handle, url } = await startTestServer({ state, proxy, adminDisabled: true });

    expect(handle.state.getConfig().dataSource).toBe('mock');
    expect(() => handle.state.updateConfig({ dataSource: 'proxy' })).toThrow('proxy mode is disabled');

    const routes: Array<[string, string]> = [
      ['GET', '/admin'],
      ['GET', '/admin/'],
      ['GET', '/admin/api/state'],
      ['PATCH', '/admin/api/config'],
      ['POST', '/admin/api/slot'],
      ['POST', '/admin/api/day/preset'],
      ['POST', '/admin/api/proxy/snapshot'],
      ['DELETE', '/admin/api/holds/test-id'],
      ['DELETE', '/admin/api/bookings'],
    ];
    for (const [method, path] of routes) {
      const res = await fetch(`${url}${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
    }

    const runtime = (await (await fetch(`${url}/api/v1/mock/runtime`)).json()) as { dataSource: string };
    expect(runtime.dataSource).toBe('mock');

    const day1 = handle.state.getWindowDates()[1];
    const availRes = await fetch(`${url}/api/v1/randevu/musaitlik/hamzabeyli?gun=${day1}`);
    expect(availRes.status).toBe(200);
    expect(proxyCalls).toBe(0);
  });

  it('demoLoop циклічно відкриває і закриває слоти та чисто зупиняється при stop()', async () => {
    const fixedNow = new Date('2026-12-16T10:00:00+03:00');
    const { handle } = await startTestServer({ now: () => fixedNow, demoLoopIntervalMs: 40 });
    const dates = handle.state.getWindowDates();
    const day1 = dates[1];
    const slot660 = () => handle.state.getAvailability(day1).dilimler.find((s) => s.baslangicDakika === 660)!;
    const slot840 = () => handle.state.getAvailability(day1).dilimler.find((s) => s.baslangicDakika === 840)!;

    expect(slot660().kalan).toBe(0);
    expect(slot840().kalan).toBe(0);

    // Tick 1 opens day1 660 (2 spots)
    await vi.waitFor(() => {
      expect(slot660().kalan).toBe(2);
    }, { timeout: 1000, interval: 10 });

    // Tick 2 closes day1 660
    await vi.waitFor(() => {
      expect(slot660().kalan).toBe(0);
    }, { timeout: 1000, interval: 10 });

    // Tick 3 opens day1 840 (3 spots)
    await vi.waitFor(() => {
      expect(slot840().kalan).toBe(3);
    }, { timeout: 1000, interval: 10 });

    await handle.stop();
    const snapshotAfterStop = slot840().kalan;
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(slot840().kalan).toBe(snapshotAfterStop);
  });
});
