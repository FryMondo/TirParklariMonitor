import { afterEach, describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright';
import { createMockServer, type MockServerHandle } from '../mock_site/server.js';
import { MockState } from '../mock_site/state.js';
import { RealDataProxy } from '../mock_site/proxy.js';
import { TURNSTILE_TEST_KEYS, TurnstileService } from '../mock_site/turnstile.js';
import { fetchDate, HttpError } from '../src/http.js';
import { classify } from '../src/model.js';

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

    const relaxedOk = await fetch(`${url}/randevu/al?handler=Baslat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        RequestVerificationToken: csrf,
        'X-Turnstile': 'mock-local-token',
      },
      body: JSON.stringify({ gun: day1, dilimBaslangicDakika: 900 }),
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
      body: JSON.stringify({ gun: day1, dilimBaslangicDakika: 900 }),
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
      body: JSON.stringify({ gun: day1, dilimBaslangicDakika: 900 }),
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
        body: JSON.stringify({ gun: day1, dilimBaslangicDakika: 900 }),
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

  it('працює у Playwright: висувна адмін-панель, клік-редагування слотів, спрощена валідація та /admin', async () => {
    const { handle, url } = await startTestServer();
    const day0 = handle.state.getWindowDates()[0];
    // Ensure slot 23:30 (1410) is occupied initially for deterministic click-edit test
    handle.state.setSlot(day0, 1410, { kalan: 0, acik: false, kapali: false });

    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${url}/randevu/al?park=hamzabeyli&lang=uk`, { waitUntil: 'domcontentloaded' });
      await page.locator('#slotIzgara .slot').first().waitFor();

      // Open slide-out drawer
      await page.locator('#btnAdminDrawer').click();
      await page.locator('#adminDrawerBody .admin-grid').waitFor({ state: 'visible' });

      // Enable click-edit mode and switch validation to relaxed
      await page.locator('#admEditModeToggle').check();
      await page.locator('#editModeBanner').waitFor({ state: 'visible' });
      await page.locator('input[name="adminValidation"][value="relaxed"]').check();

      // Close drawer to interact cleanly with slots
      await page.locator('#btnAdminDrawerClose').click();

      const expectSlotText = async (min: number, expectedText: string) => {
        await page.waitForFunction(
          ({ m, txt }) => {
            const el = document.querySelector(`#slotIzgara .slot[data-dakika="${m}"] .slot-yer`);
            return el?.textContent?.trim() === txt;
          },
          { m: min, txt: expectedText },
          { timeout: 5000 },
        );
      };

      const slotBtn = page.locator('#slotIzgara .slot[data-dakika="1410"]');
      // Click cycles 0 -> 2 -> 5, Shift+Click -> 0
      await slotBtn.click();
      await expectSlotText(1410, '2 місць');
      expect(await slotBtn.getAttribute('aria-pressed')).toBe('false');

      await slotBtn.click();
      await expectSlotText(1410, '5 місць');

      await slotBtn.click({ modifiers: ['Shift'] });
      await expectSlotText(1410, 'Зайнято');

      // Leave 2 slots open, turn off edit mode, select slot, submit with empty form (relaxed)
      await slotBtn.click();
      await expectSlotText(1410, '2 місць');

      await page.locator('#btnAdminDrawer').click();
      await page.locator('#admEditModeToggle').uncheck();
      await page.locator('#btnAdminDrawerClose').click();

      await slotBtn.click();
      expect(await slotBtn.getAttribute('aria-pressed')).toBe('true');
      await page.locator('#btnGonder').click();

      await page.locator('#viewOtp').waitFor({ state: 'visible' });

      // Open drawer and verify active hold with OTP badge is shown
      await page.locator('#btnAdminDrawer').click();
      await page.locator('#adminDrawerBody .otp-code-badge').waitFor({ state: 'visible' });
      const otpBadgeText = await page.locator('#adminDrawerBody .otp-code-badge').first().innerText();
      expect(otpBadgeText).toBe('123456');

      // Fullscreen /admin page
      const adminPage = await browser.newPage();
      await adminPage.goto(`${url}/admin`, { waitUntil: 'domcontentloaded' });
      await adminPage.locator('#adminPageBody .admin-slot-grid').waitFor({ state: 'visible' });
      expect(await adminPage.locator('#adminPageBody .admin-section').count()).toBe(6);
      await adminPage.close();
    } finally {
      await browser.close();
    }
  }, 30000);
});
