import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatDuration, formatError, formatLogTimestamp, Logger, maskPhone, redactSecrets } from '../src/logger.js';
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
  it('форматує час у +03:00 та тривалості українською', () => {
    const dt = new Date('2026-12-15T17:15:00.000Z');
    expect(formatLogTimestamp(dt)).toBe('2026-12-15 20:15:00 +03:00');
    expect(formatDuration(14)).toBe('14 мс');
    expect(formatDuration(1450)).toBe('1.45 с');
    expect(formatDuration(10_000)).toBe('10 с');
    expect(formatDuration(125_000)).toBe('2 хв 5 с');
    expect(formatDuration(120_000)).toBe('2 хв');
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

    expect(infoLogs).toEqual(['2026-11-02: пропущено 25 інтервалів у невідомому стані (подробиці в DEBUG).']);
    expect(debugLogs).toHaveLength(25);
  });

  it('redactSecrets не падає на порожніх секретах', () => {
    expect(redactSecrets('ok', ['', '   '])).toBe('ok');
  });
});
