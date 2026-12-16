import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetricsRecorder, summarize } from '../src/metrics.js';
import { buildReport, filterMetrics, parseArgs, parseSinceDuration, readMetrics } from '../cli/metrics-report.js';

const dirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tir-metrics-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('MetricsRecorder та metrics-report', () => {
  it('записує таймери (включно з від’ємним poll_drift_ms) та лічильники у NDJSON', () => {
    const dir = makeDir();
    const now = new Date('2026-12-15T17:15:20.024Z');
    const recorder = new MetricsRecorder({ dir, mode: 'mock', session: 's_4f9a', now: () => now });

    recorder.timing('availability_request_ms', 12.3456, { date: '2026-12-16', status: 200 });
    recorder.timing('poll_drift_ms', -15.5, { date: '2026-12-16', target_ms: 10000 });
    recorder.count('http_requests_total', 1, { status: 200, kind: 'ok' });

    const lines = readFileSync(recorder.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toEqual({
      ts: '2026-12-15T20:15:20.024+03:00',
      session: 's_4f9a',
      mode: 'mock',
      type: 'timing',
      name: 'availability_request_ms',
      value: 12.346,
      tags: { date: '2026-12-16', status: 200 },
    });
    expect(lines[1].value).toBe(-15.5);
    expect(lines[2]).toMatchObject({ type: 'counter', name: 'http_requests_total', value: 1 });
  });

  it('summarize обчислює min, mean, p50, p95, p99, max', () => {
    expect(summarize([])).toEqual({ count: 0 });
    const samples = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(summarize(samples)).toEqual({
      count: 100,
      min: 1,
      max: 100,
      mean: 50.5,
      p50: 50,
      p95: 95,
      p99: 99,
    });
  });

  it('parseArgs та parseSinceDuration розбирають фільтри CLI', () => {
    expect(parseSinceDuration('30m')).toBe(1_800_000);
    expect(parseSinceDuration('1h')).toBe(3_600_000);
    expect(parseSinceDuration('24h')).toBe(86_400_000);
    expect(parseSinceDuration('7d')).toBe(604_800_000);
    expect(() => parseSinceDuration('abc')).toThrow('--since');

    expect(parseArgs(['--last', '--mode', 'mock', '--since=1h'])).toEqual({
      file: 'logs/metrics.jsonl',
      last: true,
      mode: 'mock',
      sinceMs: 3_600_000,
      sinceRaw: '1h',
      help: false,
    });
    expect(() => parseArgs(['--mode', 'staging'])).toThrow('--mode');
  });

  it('фільтрує (--last, --mode, --since) і будує таблиці таймерів та лічильників', () => {
    const dir = makeDir();
    const file = join(dir, 'metrics.jsonl');
    const baseMs = Date.parse('2026-12-15T20:00:00+03:00');

    const records = [
      { ts: new Date(baseMs - 7_200_000).toISOString(), session: 's_old', mode: 'real', type: 'timing', name: 'availability_request_ms', value: 250 },
      { ts: new Date(baseMs - 600_000).toISOString(), session: 's_1', mode: 'mock', type: 'timing', name: 'availability_request_ms', value: 10 },
      { ts: new Date(baseMs - 300_000).toISOString(), session: 's_2', mode: 'mock', type: 'timing', name: 'availability_request_ms', value: 20 },
      { ts: new Date(baseMs - 300_000).toISOString(), session: 's_2', mode: 'mock', type: 'counter', name: 'http_requests_total', value: 1, tags: { status: 200, kind: 'ok' } },
      { ts: new Date(baseMs - 200_000).toISOString(), session: 's_2', mode: 'mock', type: 'counter', name: 'http_requests_total', value: 1, tags: { status: 503, kind: 'server' } },
      { ts: new Date(baseMs - 200_000).toISOString(), session: 's_2', mode: 'mock', type: 'counter', name: 'slots_detected_total', value: 1, tags: { date: '2026-12-16', event: 'new' } },
      { ts: new Date(baseMs - 100_000).toISOString(), session: 's_2', mode: 'mock', type: 'counter', name: 'booking_attempts_total', value: 1, tags: { outcome: 'booked' } },
      { ts: new Date(baseMs - 100_000).toISOString(), session: 's_2', mode: 'mock', type: 'counter', name: 'turnstile_events_total', value: 1, tags: { stage: 'baslat', result: 'ready' } },
      { ts: new Date(baseMs - 50_000).toISOString(), session: 's_2', mode: 'mock', type: 'counter', name: 'telegram_deliveries_total', value: 1, tags: { kind: 'CHANGE', result: 'sent' } },
    ];
    writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join('\n')}\n{broken_json`, 'utf8');

    const loaded = readMetrics(file);
    expect(loaded).toHaveLength(9);

    const mockSince1h = filterMetrics(loaded, { mode: 'mock', sinceMs: 3_600_000, now: baseMs });
    expect(mockSince1h).toHaveLength(8);

    const lastOnly = filterMetrics(loaded, { mode: 'mock', last: true, now: baseMs });
    expect(lastOnly).toHaveLength(7);
    expect(lastOnly.every((r) => r.session === 's_2')).toBe(true);

    const report = buildReport(lastOnly);
    expect(report.timingRows).toEqual([
      { name: 'availability_request_ms', count: 1, min: 20, mean: 20, p50: 20, p95: 20, p99: 20, max: 20 },
    ]);
    expect(report.summary.http).toEqual({ total: 2, ok: 1, successRatePct: 50, byKind: { ok: 1, server: 1 } });
    expect(report.summary.slotsDetected).toEqual({ total: 1, byEvent: { new: 1 } });
    expect(report.summary.bookingAttempts).toEqual({ total: 1, byOutcome: { booked: 1 } });
    expect(report.summary.turnstileEvents).toEqual({ total: 1, byStageResult: { 'baslat:ready': 1 } });
    expect(report.summary.telegramDeliveries).toEqual({ total: 1, byResult: { sent: 1 } });
  });
});
