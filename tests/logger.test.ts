import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatDuration, formatError, formatErrorDetail, formatLogTimestamp, Logger, maskPhone, redactSecrets } from '../src/logger.js';
import { update, type State } from '../src/core.js';
import type { Slot } from '../src/model.js';

const dirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tir-logger-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Logger та форматування', () => {
  it('форматує час у +03:00 та тривалості англійською (ASCII)', () => {
    const dt = new Date('2026-12-15T17:15:00.000Z');
    expect(formatLogTimestamp(dt)).toBe('2026-12-15 20:15:00 +03:00');
    expect(formatDuration(14)).toBe('14 ms');
    expect(formatDuration(1450)).toBe('1.45 s');
    expect(formatDuration(10_000)).toBe('10 s');
    expect(formatDuration(125_000)).toBe('2 m 5 s');
    expect(formatDuration(120_000)).toBe('2 m');
  });

  it('фільтрує рівні логування та маскує секрети', () => {
    const dir = makeDir();
    const logger = new Logger({ dir, level: 'warn', secrets: ['super-secret-key'] });
    const now = new Date('2026-12-15T17:15:00.000Z');

    logger.debug('http', 'debug hidden', now);
    logger.info('http', 'info hidden', now);
    logger.warn('http', 'token 12345678:ABCDEFGHIJKLMNOPQRSTUVWXYZabcd key super-secret-key', now);
    logger.error('tg_bot', formatError(new Error('fail super-secret-key'), ['super-secret-key']), now);

    const content = readFileSync(join(dir, 'monitor.log'), 'utf8');
    expect(content).not.toContain('debug hidden');
    expect(content).not.toContain('info hidden');
    expect(content).toContain('[2026-12-15 20:15:00 +03:00] [WARN] [http]');
    expect(content).toContain('[REDACTED_TOKEN]');
    expect(content).toContain('[REDACTED]');
    expect(content).not.toContain('super-secret-key');
    expect(content).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZabcd');
    expect(maskPhone('+380671234567')).toBe('***4567');
  });

  it('виконує добову ротацію за часом Стамбула і очищує старі .log та .jsonl', () => {
    const dir = makeDir();
    const logger = new Logger({ dir, retentionDays: 7 });
    const day1 = new Date('2026-12-14T20:59:00.000Z'); // 23:59 +03:00 on 2026-12-14
    const day2 = new Date('2026-12-14T21:01:00.000Z'); // 00:01 +03:00 on 2026-12-15

    logger.info('app', 'перший день', day1);
    utimesSync(join(dir, 'monitor.log'), day1, day1);
    logger.info('app', 'другий день', day2);

    expect(readFileSync(join(dir, 'monitor.2026-12-14.log'), 'utf8')).toContain('перший день');
    expect(readFileSync(join(dir, 'monitor.log'), 'utf8')).toContain('другий день');

    // Also test suffixing on collision
    utimesSync(join(dir, 'monitor.log'), day1, day1);
    logger.info('app', 'колізія', day2);
    expect(readdirSync(dir)).toContain('monitor.2026-12-14.1.log');

    // Test cleanup of old .log and .jsonl
    const oldTime = new Date(day2.valueOf() - 10 * 86_400_000);
    const oldMetrics = join(dir, 'metrics.2026-12-01.jsonl');
    writeFileSync(oldMetrics, '{}\n', 'utf8');
    utimesSync(oldMetrics, oldTime, oldTime);
    utimesSync(join(dir, 'monitor.2026-12-14.log'), oldTime, oldTime);

    logger.cleanup(day2);
    const files = readdirSync(dir);
    expect(files).not.toContain('metrics.2026-12-01.jsonl');
    expect(files).not.toContain('monitor.2026-12-14.log');
  });

  it('згортає 25 невідомих слотів у 1 підсумковий рядок і 25 DEBUG-рядків', () => {
    const state: State = { version: 1, slots: {} };
    const slots: Slot[] = Array.from({ length: 25 }, (_, i) => ({
      baslangicDakika: i * 30,
      baslangic: `${String(Math.floor((i * 30) / 60)).padStart(2, '0')}:${String((i * 30) % 60).padStart(2, '0')}`,
      bitis: `${String(Math.floor(((i + 1) * 30) / 60)).padStart(2, '0')}:${String(((i + 1) * 30) % 60).padStart(2, '0')}`,
      kapasite: 17,
      kalan: 2,
      acik: false,
      kapali: false,
    }));
    const infoLogs: string[] = [];
    const debugLogs: string[] = [];
    update(state, 'hamzabeyli', '2026-11-02', slots, (m) => infoLogs.push(m), (m) => debugLogs.push(m));

    expect(infoLogs).toEqual(['2026-11-02: skipped 25 slots in unknown state (see DEBUG for details).']);
    expect(debugLogs).toHaveLength(25);
  });

  it('розгортає ланцюжок err.cause та AggregateError і не зациклюється', () => {
    const leaf = Object.assign(new Error('unable to verify the first certificate'), {
      code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    });
    const top = new TypeError('fetch failed', { cause: leaf });
    expect(formatErrorDetail(top)).toBe(
      'fetch failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE: unable to verify the first certificate)',
    );
    expect(formatError(top)).toBe(
      'TypeError: fetch failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE: unable to verify the first certificate)',
    );

    const agg = new AggregateError(
      [Object.assign(new Error('connect ECONNREFUSED ::1:8787'), { code: 'ECONNREFUSED' })],
      '',
    );
    const aggFetch = new TypeError('fetch failed', { cause: agg });
    expect(formatErrorDetail(aggFetch)).toContain('ECONNREFUSED');

    // Cycle safety + secret redaction inside cause
    const a: Error & { cause?: unknown } = new Error('outer');
    const b: Error & { cause?: unknown } = new Error('secret-token-xyz', { cause: a });
    a.cause = b;
    expect(formatErrorDetail(a, ['secret-token-xyz'])).toContain('[REDACTED]');
  });

  it('з consoleLevel=warn виводить у консоль лише WARN та ERROR, зберігаючи INFO у файл', () => {
    const dir = makeDir();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const logger = new Logger({ dir, level: 'info', consoleLevel: 'warn', echoToConsole: true });
      const now = new Date('2026-12-15T17:15:00.000Z');
      logger.info('mock', 'info hidden from terminal', now);
      logger.warn('mock', 'warn visible in terminal', now);
      logger.error('mock', 'error visible in terminal', now);

      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toBe('[2026-12-15 20:15:00 +03:00] [WARN] [mock] warn visible in terminal');
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy.mock.calls[0][0]).toBe('[2026-12-15 20:15:00 +03:00] [ERROR] [mock] error visible in terminal');

      const fileContent = readFileSync(join(dir, 'monitor.log'), 'utf8');
      expect(fileContent).toContain('[INFO] [mock] info hidden from terminal');
      expect(fileContent).toContain('[WARN] [mock] warn visible in terminal');
      expect(fileContent).toContain('[ERROR] [mock] error visible in terminal');
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('redactSecrets не падає на порожніх секретах', () => {
    expect(redactSecrets('ok', ['', '   '])).toBe('ok');
  });
});
