import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { availabilityUrl, bookingPageUrl, getTargetBaseUrl, isReal, loadConfig } from '../src/config.js';
import { fetchDate } from '../src/http.js';
import { notice } from '../src/metrics.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('config', () => {
  it('використовує реальний сайт за замовчуванням, коли IS_REAL не задано', () => {
    expect(isReal({})).toBe(true);
    expect(getTargetBaseUrl({})).toBe('https://tirparklari.com.tr');
  });

  it('перемикається на mock URL при IS_REAL=false і підтримує MOCK_HOST/MOCK_PORT та MOCK_BASE_URL', () => {
    expect(getTargetBaseUrl({ IS_REAL: 'false' })).toBe('http://localhost:8787');
    expect(getTargetBaseUrl({ IS_REAL: '0', MOCK_HOST: '127.0.0.1', MOCK_PORT: '9000' })).toBe('http://127.0.0.1:9000');
    expect(getTargetBaseUrl({ IS_REAL: 'false', MOCK_BASE_URL: 'http://mock-site:8787/' })).toBe('http://mock-site:8787');
  });

  it('використовує кастомний REAL_BASE_URL при IS_REAL=1', () => {
    expect(getTargetBaseUrl({ IS_REAL: '1', REAL_BASE_URL: 'https://custom.example.com/' })).toBe('https://custom.example.com');
  });

  it('відхиляє некоректні значення змінних конфігурації', () => {
    expect(() => loadConfig({ IS_REAL: 'yes' })).toThrow('IS_REAL');
    expect(() => loadConfig({ MOCK_PORT: '70000' })).toThrow('MOCK_PORT');
    expect(() => loadConfig({ LOG_LEVEL: 'trace' })).toThrow('LOG_LEVEL');
    expect(() => loadConfig({ REAL_BASE_URL: 'ftp://x' })).toThrow('REAL_BASE_URL');
  });

  it('формує availabilityUrl та bookingPageUrl для вибраного режиму', () => {
    expect(availabilityUrl('2026-11-04', { IS_REAL: 'false' })).toBe(
      'http://localhost:8787/api/v1/randevu/musaitlik/hamzabeyli?gun=2026-11-04',
    );
    expect(bookingPageUrl({ IS_REAL: 'false' })).toBe(
      'http://localhost:8787/randevu/al?park=hamzabeyli&lang=uk',
    );
  });

  it('fetchDate звертається до mock-адреси при IS_REAL=false', async () => {
    vi.stubEnv('IS_REAL', 'false');
    const fixture = readFileSync(new URL('./fixtures/2026-11-04.json', import.meta.url), 'utf8');
    let requestedUrl = '';
    const client: typeof fetch = async (input) => {
      requestedUrl = String(input);
      return new Response(fixture, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const data = await fetchDate('2026-11-04', 5000, new AbortController().signal, client);
    expect(requestedUrl).toBe('http://localhost:8787/api/v1/randevu/musaitlik/hamzabeyli?gun=2026-11-04');
    expect(data.gun).toBe('2026-11-04');
  });

  it('notice повертає URL відповідно до IS_REAL', () => {
    expect(notice({ IS_REAL: 'false' })).toContain('http://localhost:8787/randevu/al?park=hamzabeyli&lang=uk');
  });

  it('RESPECT_RETRY_AFTER за замовчуванням true для IS_REAL=true і false для IS_REAL=false та поважає явне перевизначення', () => {
    expect(loadConfig({}).respectRetryAfter).toBe(true);
    expect(loadConfig({ IS_REAL: 'true' }).respectRetryAfter).toBe(true);
    expect(loadConfig({ IS_REAL: 'false' }).respectRetryAfter).toBe(false);
    expect(loadConfig({ IS_REAL: 'true', RESPECT_RETRY_AFTER: 'false' }).respectRetryAfter).toBe(false);
    expect(loadConfig({ IS_REAL: 'false', RESPECT_RETRY_AFTER: 'true' }).respectRetryAfter).toBe(true);
    expect(() => loadConfig({ RESPECT_RETRY_AFTER: 'maybe' })).toThrow('RESPECT_RETRY_AFTER');
  });

  it('парсить MOCK_ADMIN_DISABLED і MOCK_DEMO_LOOP_SECONDS та відхиляє некоректні значення', () => {
    const defaults = loadConfig({});
    expect(defaults.mockAdminDisabled).toBe(false);
    expect(defaults.mockDemoLoopSeconds).toBe(0);

    const enabled = loadConfig({ MOCK_ADMIN_DISABLED: 'true', MOCK_DEMO_LOOP_SECONDS: '45' });
    expect(enabled.mockAdminDisabled).toBe(true);
    expect(enabled.mockDemoLoopSeconds).toBe(45);

    expect(() => loadConfig({ MOCK_ADMIN_DISABLED: 'invalid' })).toThrow('MOCK_ADMIN_DISABLED');
    expect(() => loadConfig({ MOCK_DEMO_LOOP_SECONDS: '-1' })).toThrow('MOCK_DEMO_LOOP_SECONDS');
    expect(() => loadConfig({ MOCK_DEMO_LOOP_SECONDS: '90000' })).toThrow('MOCK_DEMO_LOOP_SECONDS');
  });
});
