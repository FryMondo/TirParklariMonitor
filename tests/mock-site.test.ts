import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright';
import { createMockServer, type MockServerHandle } from '../mock_site/server.js';
import { MockState } from '../mock_site/state.js';
import { calendarDates } from '../src/booking/calendar.js';
import { turnstileState } from '../src/booking/browser.js';
import { fillLive, observe, validate } from '../src/booking/live.js';
import { fetchDate } from '../src/http.js';
import { Logger } from '../src/logger.js';
import { contradictoryTotals, missingCoverage, parseResponse } from '../src/model.js';
import { openRequestState } from '../src/request-state.js';
import { RequestCoordinator } from '../src/request-coordinator.js';
import { Repository } from '../tg_bot/database.js';
import { formatAvailability, SharedMonitor } from '../tg_bot/monitor.js';

const handles: MockServerHandle[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (handles.length) {
    const h = handles.pop()!;
    await h.stop();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function startTestServer(opts: Parameters<typeof createMockServer>[0] = {}) {
  const handle = createMockServer({ host: '127.0.0.1', port: 0, ...opts });
  handles.push(handle);
  const url = await handle.start();
  return { handle, url };
}

describe('mock_site', () => {
  it('відповідає контракту Availability API для всіх 4 днів та працює з fetchDate при IS_REAL=false', async () => {
    const now = new Date('2026-12-16T10:00:00+03:00');
    const { handle, url } = await startTestServer({ now: () => now });
    const dates = handle.state.getWindowDates();
    expect(dates).toHaveLength(4);

    vi.stubEnv('IS_REAL', 'false');
    vi.stubEnv('MOCK_BASE_URL', url);

    for (const date of dates) {
      const data = await fetchDate(date, 5000, new AbortController().signal);
      expect(data.gun).toBe(date);
      expect(data.dilimler).toHaveLength(48);
      expect(parseResponse(data, date).gun).toBe(date);
      expect(missingCoverage(data)).toBe(false);
      expect(contradictoryTotals(data)).toBe(false);
    }

    // Past slots today (<= 10:00 TR = 600 min) must be occupied
    const todayData = await fetchDate(dates[0], 5000, new AbortController().signal);
    const pastSlot = todayData.dilimler.find((s) => s.baslangicDakika === 540)!;
    expect(pastSlot.kalan).toBe(0);
    expect(pastSlot.acik).toBe(false);

    // Invalid gun param -> 400 JSON
    const badRes = await fetch(`${url}/api/v1/randevu/musaitlik/hamzabeyli?gun=bad-date`);
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as { ok: boolean; hata: string };
    expect(badJson.ok).toBe(false);
    expect(badJson.hata).toBe('invalid_date');
  });

  it('віддає коректну HTML-сторінку для calendarDates() і статику CSS/JS', async () => {
    const { handle, url } = await startTestServer();
    const rootRes = await fetch(url, { redirect: 'manual' });
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get('location')).toBe('/randevu/al?park=hamzabeyli&lang=uk');

    const pageRes = await fetch(`${url}/randevu/al?park=hamzabeyli&lang=uk`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get('content-type')).toContain('text/html');
    const html = await pageRes.text();
    expect(calendarDates(html)).toEqual(handle.state.getWindowDates());

    // Stage 6.5: cleaned main page UI + mandatory #inUyari + clickable Tır Parkları link
    expect(html).not.toContain('TOBB · GTI');
    expect(html).not.toContain('btnAdminDrawer');
    expect(html).not.toContain('adminDrawer');
    expect(html).not.toContain('langMenu');
    expect(html).not.toContain('countrySearch');
    expect(html).not.toContain('kanalSms');
    expect(html).not.toContain('Важливі правила TIR-парку Hamzabeyli');
    expect(html).not.toContain('Час очікування');
    expect(html).not.toContain('Пошук транспортного засобу');
    expect(html).toContain('href="/randevu/al?park=hamzabeyli&amp;lang=uk"');
    expect(html).toContain('href="/admin"');
    expect(html).toContain('id="inUyari"');

    const cssRes = await fetch(`${url}/css/site.css`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('content-type')).toContain('text/css');

    const jsRes = await fetch(`${url}/js/randevu.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toContain('javascript');
  });

  it('виконує повний життєвий цикл бронювання (CSRF, Turnstile, Baslat, TekrarGonder, Dogrula та закінчення hold)', async () => {
    let clockMs = Date.parse('2026-12-16T10:00:00+03:00');
    const now = () => new Date(clockMs);
    const state = new MockState({ now, holdSeconds: 60, fixedOtp: '123456', resendCooldownSeconds: 30 });
    const { url } = await startTestServer({ state, now });

    const pageRes = await fetch(`${url}/randevu/al?park=hamzabeyli&lang=uk`);
    const html = await pageRes.text();
    const csrfMatch = html.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/);
    expect(csrfMatch).not.toBeNull();
    const csrf = csrfMatch![1];

    // Missing CSRF -> 403
    const noCsrfRes = await fetch(`${url}/randevu/al?handler=Oturum`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(noCsrfRes.status).toBe(403);

    // Oturum -> 200
    const oturumRes = await fetch(`${url}/randevu/al?handler=Oturum`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', RequestVerificationToken: csrf },
      body: '{}',
    });
    expect(oturumRes.status).toBe(200);

    // Baslat without X-Turnstile -> 400 captcha_failed
    const day1 = state.getWindowDates()[1];
    state.setSlot(day1, 900, { kalan: 1, acik: true, kapali: false });

    const noTurnstileRes = await fetch(`${url}/randevu/al?handler=Baslat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', RequestVerificationToken: csrf },
      body: JSON.stringify({ gun: day1, dilimBaslangicDakika: 900 }),
    });
    expect(noTurnstileRes.status).toBe(400);
    expect(((await noTurnstileRes.json()) as { hata: string }).hata).toBe('captcha_failed');

    // Baslat with invalid phone -> 400 validation_error
    const invalidPayload = {
      site: 'hamzabeyli',
      gun: day1,
      dilimBaslangicDakika: 900,
      cekiciPlaka: 'AA1234BB',
      dorsePlaka: '',
      dorseYok: true,
      yuklu: true,
      belgeTuruId: '1',
      mrn: '26TR000001',
      kategoriId: '5',
      uyrukId: '2',
      ulke: 'UA',
      telefon: '123',
      uyarilarOnaylandi: true,
      kanal: 'whatsapp',
    };
    const badPhoneRes = await fetch(`${url}/randevu/al?handler=Baslat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        RequestVerificationToken: csrf,
        'X-Turnstile': 'mock-local-token',
      },
      body: JSON.stringify(invalidPayload),
    });
    expect(badPhoneRes.status).toBe(400);
    expect(((await badPhoneRes.json()) as { hata: string }).hata).toBe('validation_error');

    // Valid Baslat -> 200 and decrements kalan 1 -> 0 (acik=false)
    const validPayload = { ...invalidPayload, telefon: '671234567' };
    const baslatRes = await fetch(`${url}/randevu/al?handler=Baslat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        RequestVerificationToken: csrf,
        'X-Turnstile': 'mock-local-token',
      },
      body: JSON.stringify(validPayload),
    });
    expect(baslatRes.status).toBe(200);
    const baslatJson = (await baslatRes.json()) as { ok: boolean; otpId: string; tutmaKalanSaniye: number };
    expect(baslatJson.ok).toBe(true);
    expect(baslatJson.tutmaKalanSaniye).toBe(60);

    const afterHold = state.getAvailability(day1).dilimler.find((s) => s.baslangicDakika === 900)!;
    expect(afterHold.kalan).toBe(0);
    expect(afterHold.acik).toBe(false);

    // Second Baslat on full slot -> 409 slot_full
    const fullRes = await fetch(`${url}/randevu/al?handler=Baslat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        RequestVerificationToken: csrf,
        'X-Turnstile': 'mock-local-token',
      },
      body: JSON.stringify(validPayload),
    });
    expect(fullRes.status).toBe(409);
    expect(((await fullRes.json()) as { hata: string }).hata).toBe('slot_full');

    // TekrarGonder cooldown (before 30s) -> 400 resend_wait, after 31s -> 200
    const resendTooEarly = await fetch(`${url}/randevu/al?handler=TekrarGonder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', RequestVerificationToken: csrf },
      body: JSON.stringify({ otpId: baslatJson.otpId }),
    });
    expect(resendTooEarly.status).toBe(400);
    expect(((await resendTooEarly.json()) as { hata: string }).hata).toBe('resend_wait');

    clockMs += 31_000;
    const resendOk = await fetch(`${url}/randevu/al?handler=TekrarGonder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', RequestVerificationToken: csrf },
      body: JSON.stringify({ otpId: baslatJson.otpId }),
    });
    expect(resendOk.status).toBe(200);

    // Dogrula wrong OTP -> 400 otp_invalid
    const badOtp = await fetch(`${url}/randevu/al?handler=Dogrula`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', RequestVerificationToken: csrf },
      body: JSON.stringify({ otpId: baslatJson.otpId, kod: '000000' }),
    });
    expect(badOtp.status).toBe(400);
    expect(((await badOtp.json()) as { hata: string }).hata).toBe('otp_invalid');

    // Dogrula right OTP -> 200 with HB- code and SVG QR
    const okOtp = await fetch(`${url}/randevu/al?handler=Dogrula`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', RequestVerificationToken: csrf },
      body: JSON.stringify({ otpId: baslatJson.otpId, kod: '123456' }),
    });
    expect(okOtp.status).toBe(200);
    const okOtpJson = (await okOtp.json()) as { ok: boolean; qr: string; randevu: { kod: string } };
    expect(okOtpJson.ok).toBe(true);
    expect(okOtpJson.randevu.kod).toMatch(/^HB-\d{8}-\d{4}$/);
    expect(okOtpJson.qr).toMatch(/^data:image\/svg\+xml;base64,/);

    // Hold expiry restores slot kalan and returns otp_expired
    state.setSlot(day1, 960, { kalan: 1, acik: true, kapali: false });
    const expHoldRes = await fetch(`${url}/randevu/al?handler=Baslat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        RequestVerificationToken: csrf,
        'X-Turnstile': 'mock-local-token',
      },
      body: JSON.stringify({ ...validPayload, dilimBaslangicDakika: 960 }),
    });
    const expHoldJson = (await expHoldRes.json()) as { otpId: string };
    expect(state.getAvailability(day1).dilimler.find((s) => s.baslangicDakika === 960)!.kalan).toBe(0);

    clockMs += 61_000;
    const restored = state.getAvailability(day1).dilimler.find((s) => s.baslangicDakika === 960)!;
    expect(restored.kalan).toBe(1);
    expect(restored.acik).toBe(true);

    const expiredVerify = await fetch(`${url}/randevu/al?handler=Dogrula`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', RequestVerificationToken: csrf },
      body: JSON.stringify({ otpId: expHoldJson.otpId, kod: '123456' }),
    });
    expect(expiredVerify.status).toBe(410);
    expect(((await expiredVerify.json()) as { hata: string }).hata).toBe('otp_expired');
  });

  it('інтегрується з tg_bot SharedMonitor при IS_REAL=false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mock-tg-'));
    tempDirs.push(dir);
    const { handle, url } = await startTestServer();

    vi.stubEnv('IS_REAL', 'false');
    vi.stubEnv('MOCK_BASE_URL', url);

    const repo = new Repository(join(dir, 'monitor.db'));
    const store = openRequestState(dir);
    const logger = new Logger({ dir: join(dir, 'logs'), level: 'warn' });
    const controller = new AbortController();
    const coordinator = new RequestCoordinator({
      timeout: 5000,
      delay: 0,
      signal: controller.signal,
      store,
    });
    const monitor = new SharedMonitor(
      repo,
      logger,
      { interval: 60_000, timeout: 5000, delay: 0 },
      controller.signal,
      fetchDate,
      () => new Date(),
      async () => {},
      coordinator,
    );

    try {
      const dates = handle.state.getWindowDates();
      const results = await monitor.getDates(dates);
      expect(results.size).toBe(4);
      const day1Result = results.get(dates[1])!;
      expect(day1Result.state).toBe('fresh');
      const text = formatAvailability(results, new Date());
      expect(text).toContain('15:00–15:30');
    } finally {
      repo.close();
      store.close();
    }
  });

  it('проходить повний E2E-цикл бронювання у Playwright через fillLive() та observe()', async () => {
    const { handle, url } = await startTestServer();
    const day1 = handle.state.getWindowDates()[1];
    const slot = handle.state.getAvailability(day1).dilimler.find((s) => s.baslangicDakika === 900 && s.kalan > 0)!;
    expect(slot).toBeDefined();

    const job = validate({
      date: day1,
      start: '15:00',
      end: '24:00',
      tractor: 'AA1234BB',
      trailer: 'AA5678XX',
      loaded: true,
      document: '1',
      mrn: '26TR0000000001',
      category: '5',
      nationality: '2',
      country: 'UA',
      phone: '+380671234567',
    });

    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${url}/randevu/al?park=hamzabeyli&lang=uk`, { waitUntil: 'domcontentloaded' });
      await page.locator('#gunSekmeleri').waitFor();

      expect(await fillLive(page, job, slot)).toBe('READY');
      expect(await turnstileState(page)).toBe('RESPONSE_PRESENT');

      await page.locator('#inUyari').check();
      await page.locator('#btnGonder').click();
      await page.locator('#kapiOnay').waitFor({ state: 'visible' });

      await page.locator('#inKapiOnay').check();
      await page.locator('#btnKapiEvet').click();

      await page.locator('#viewOtp').waitFor({ state: 'visible' });
      expect(await observe(page)).toMatchObject({ state: 'HOLD_ACTIVE', error: false });

      // Wrong OTP shows #otpHata
      await page.locator('#inKod').fill('000000');
      await page.locator('#btnDogrula').click();
      await page.locator('#otpHata').waitFor({ state: 'visible' });
      expect(await observe(page)).toMatchObject({ state: 'HOLD_ACTIVE', error: true });

      // Correct OTP completes booking
      await page.locator('#inKod').fill('123456');
      await page.locator('#btnDogrula').click();
      await page.locator('#viewDone').waitFor({ state: 'visible' });

      expect(await observe(page)).toEqual({ state: 'BOOKED' });
      const summary = await page.locator('#onayOzet').innerText();
      expect(summary).toMatch(/HB-\d{8}-\d{4}/);
    } finally {
      await browser.close();
    }
  }, 30000);
});
