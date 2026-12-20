import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchDate, HttpError, retryAfter } from '../src/http.js';
import { Logger } from '../src/logger.js';
import { MetricsRecorder } from '../src/metrics.js';
import { contradictoryTotals, missingCoverage, parseResponse } from '../src/model.js';
import { pollConfig } from '../src/poll-config.js';
import { RequestCoordinator } from '../src/request-coordinator.js';
import { openRequestState } from '../src/request-state.js';

const date = '2026-11-04';
const nextDate = '2026-11-05';
const otherDate = '2026-11-06';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/2026-11-04.json', import.meta.url), 'utf8'));
const data = (gun: string) => parseResponse({ ...fixture, gun }, gun);
const signal = new AbortController().signal;
const start = Date.parse('2026-11-02T09:00:00Z');
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it('встановлює значення конфігурації опитування і дозволяє REQUEST_DELAY_MS=0', () => {
  expect(pollConfig({ IS_REAL: 'true' })).toEqual({ interval: 60000, periodInterval: 10000, timeout: 10000, delay: 1000 });
  expect(pollConfig({ IS_REAL: 'false' })).toEqual({ interval: 60000, periodInterval: 10000, timeout: 10000, delay: 0 });
  expect(pollConfig({ POLL_INTERVAL_SECONDS: '60', PERIOD_POLL_INTERVAL_SECONDS: '1', REQUEST_DELAY_MS: '0' })).toMatchObject({
    interval: 60000,
    periodInterval: 1000,
    delay: 0,
  });
  for (const value of ['0', '-1', 'x', '', '1.5', 'Infinity']) {
    expect(() => pollConfig({ POLL_INTERVAL_SECONDS: value })).toThrow('POLL_INTERVAL_SECONDS');
    expect(() => pollConfig({ PERIOD_POLL_INTERVAL_SECONDS: value })).toThrow('PERIOD_POLL_INTERVAL_SECONDS');
  }
  expect(() => pollConfig({ REQUEST_DELAY_MS: '-5' })).toThrow('REQUEST_DELAY_MS');
});

it.each(['manual', 'once'] as const)('для %s розносить GET і припиняє пакет лише при respectRetryAfter=true після HTTP 429', async (reason) => {
  let now = start;
  const wait = vi.fn(async (ms: number) => {
    now += ms;
  });
  const client = vi.fn(async (day: string) => {
    if (day === otherDate) throw new HttpError('HTTP 429', 429, 120_000);
    return data(day);
  });
  const requests = new RequestCoordinator({ timeout: 1000, delay: 30000, signal, client, respectRetryAfter: true, now: () => now, wait });
  const results = await Promise.all([date, nextDate, otherDate, '2026-11-07'].map((day) => requests.request(day, 60000, reason)));
  expect(wait.mock.calls).toEqual([
    [30000, signal],
    [30000, signal],
  ]);
  expect(client.mock.calls.map(([day]) => day)).toEqual([date, nextDate, otherDate]);
  expect(results[3]).toMatchObject({ state: 'rate_limited', nextAt: start + 180_000 });
});

it('розносить background → manual → background → manual і повертає кеш без таймера', async () => {
  let now = start;
  const calls: number[] = [];
  const client = vi.fn(async (day: string) => {
    calls.push(now - start);
    return data(day);
  });
  const wait = vi.fn(async (ms: number) => {
    now += ms;
  });
  const requests = new RequestCoordinator({ timeout: 10000, delay: 1000, signal, client, now: () => now, wait });
  const first = requests.request(date, 60000, 'background');
  expect(requests.request(date, 60000, 'manual')).toBe(first);
  await Promise.all([
    first,
    requests.request(nextDate, 60000, 'manual'),
    requests.request(otherDate, 60000, 'background'),
    requests.request('2026-11-07', 60000, 'manual'),
    requests.request('2026-11-08', 60000, 'manual'),
  ]);
  expect(calls).toEqual([0, 1000, 2000, 3000, 4000]);
  expect(await requests.request('2026-11-08', 60000, 'manual')).toMatchObject({ state: 'fresh' });
  expect(wait).toHaveBeenCalledTimes(4);
  expect(client).toHaveBeenCalledTimes(5);
});

it('об’єднує одночасні запити, серіалізує різні дати й повторює через штатний інтервал без експоненційного backoff', async () => {
  vi.useFakeTimers({ now: start });
  const calls: [string, number][] = [];
  let active = 0;
  let maxActive = 0;
  let failed = false;
  const client = vi.fn(async (day: string) => {
    calls.push([day, Date.now() - start]);
    maxActive = Math.max(maxActive, ++active);
    await new Promise((resolve) => setTimeout(resolve, 100));
    active--;
    if (day === nextDate && !failed) {
      failed = true;
      throw new HttpError('HTTP 503', 503, 0, true);
    }
    return data(day);
  });
  const requests = new RequestCoordinator({
    timeout: 1000,
    delay: 1000,
    signal,
    client,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  const batch = Promise.all([
    requests.request(date, 10000, 'background'),
    requests.request(date, 10000, 'manual'),
    requests.request(nextDate, 10000, 'background'),
  ]);
  await vi.advanceTimersByTimeAsync(1200);
  await batch;
  expect(calls).toEqual([
    [date, 0],
    [nextDate, 1000],
  ]);
  expect(maxActive).toBe(1);
  expect((await requests.request(date, 10000, 'manual')).state).toBe('fresh');
  expect((await requests.request(nextDate, 10000, 'manual')).state).toBe('missing');
  // Fixed 10s interval after failure (completed at 1100 -> due at 11100; timer is at 11200)
  await vi.advanceTimersByTimeAsync(10000);
  const retry = requests.request(nextDate, 10000, 'background');
  await vi.advanceTimersByTimeAsync(100);
  await retry;
  expect(calls.at(-1)).toEqual([nextDate, 11200]);
  expect(requests.stats).toEqual({ requests: 3, successes: 2, limited: 0, errors: 1, cacheHits: 1, deduplicated: 1 });
});

it('виконує перший запит миттєво після перезапуску навіть за наявності старих пауз і автоматично скидає in_flight', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tir-restart-'));
  let now = start;
  const client = vi.fn(async (day: string) => data(day));
  let store = openRequestState(dir);
  const logs: string[] = [];
  const make = () =>
    new RequestCoordinator({
      timeout: 1000,
      delay: 10000,
      signal,
      client,
      store,
      now: () => now,
      log: (line) => logs.push(line),
    });

  try {
    expect(() => openRequestState(dir)).toThrow('collector is already running');
    // Simulate legacy pause & in-flight crash in SQLite
    store.save({ reason: 'rate_limit', until: start + 900_000, last429: start, strikes: 3, successes: 0, stopped: true });
    store.journal!.begin(start - 5000);
    store.close();

    store = openRequestState(dir);
    const requests = make();
    expect(logs.some((l) => l.includes('[WARN]') && l.includes('in_flight'))).toBe(true);

    // Must execute immediately without waiting for old pause or delay
    const res = await requests.request(date, 10000, 'background');
    expect(res.state).toBe('fresh');
    expect(res.recovery?.phase).toBe('normal');
    expect(client).toHaveBeenCalledTimes(1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('опційно поважає Retry-After при respectRetryAfter=true і відразу повертається в normal після 200 OK (без probe)', async () => {
  let now = start;
  let fail = true;
  const client = vi.fn(async (day: string) => {
    if (fail) throw new HttpError('HTTP 429', 429, 25000);
    return data(day);
  });
  const requests = new RequestCoordinator({
    timeout: 1000,
    delay: 0,
    signal,
    client,
    respectRetryAfter: true,
    now: () => now,
  });

  const first = await requests.request(date, 10000, 'background');
  expect(first.state).toBe('rate_limited');
  expect(first.recovery?.phase).toBe('cooldown');
  expect(first.nextAt).toBe(start + 25000);

  now += 24999;
  expect((await requests.request(date, 10000, 'background')).state).toBe('rate_limited');
  expect(client).toHaveBeenCalledTimes(1);

  now += 1;
  fail = false;
  const recovered = await requests.request(date, 10000, 'background');
  expect(recovered.state).toBe('fresh');
  expect(recovered.recovery?.phase).toBe('normal');
  expect(client).toHaveBeenCalledTimes(2);
});

it('за замовчуванням ігнорує 5-хв/експоненційні затримки при 429/403/503 і повторює через штатні 10 с', async () => {
  let now = start;
  const client = vi.fn(async () => {
    throw new HttpError('HTTP 429', 429, 600_000);
  });
  const requests = new RequestCoordinator({ timeout: 1000, delay: 0, signal, client, now: () => now });
  const r1 = await requests.request(date, 10000, 'background');
  expect(r1.nextAt).toBe(start + 10000);
  expect(r1.recovery?.phase).toBe('normal');

  now += 10000;
  const r2 = await requests.request(date, 10000, 'background');
  expect(r2.nextAt).toBe(start + 20000);
  expect(client).toHaveBeenCalledTimes(2);
});

it('записує таймери poll_interval_actual_ms, poll_drift_ms та лічильник http_requests_total у MetricsRecorder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tir-metrics-coord-'));
  let now = start;
  let failOnce = true;
  const metrics = new MetricsRecorder({ dir, mode: 'mock', session: 's_test', now: () => new Date(now) });
  const logger = new Logger({ dir, level: 'info' });
  const client = vi.fn(async (day: string) => {
    if (failOnce) {
      failOnce = false;
      throw new HttpError('HTTP 503', 503, 0, true);
    }
    return data(day);
  });
  const requests = new RequestCoordinator({ timeout: 1000, delay: 0, signal, client, logger, metrics, now: () => now });

  try {
    await requests.request(date, 10000, 'background');
    now += 10250;
    await requests.request(date, 10000, 'background');

    const lines = readFileSync(metrics.file, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const names = lines.map((l) => l.name);
    expect(names).toContain('poll_interval_actual_ms');
    expect(names).toContain('poll_drift_ms');
    expect(names).toContain('availability_request_ms');
    expect(names).toContain('http_requests_total');
    const drift = lines.find((l) => l.name === 'poll_drift_ms');
    expect(drift.value).toBe(250);
    const logContent = readFileSync(join(dir, 'monitor.log'), 'utf8');
    expect(logContent).toContain('+03:00] [WARN] [http]');
    expect(logContent).toContain('+03:00] [INFO] [http]');
    expect(logContent).not.toContain('metric {');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('ігнорує пошкоджений або несумісний знімок і чистить дати на турецькій півночі', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tir-bad-snapshot-'));
  const midnight = Date.parse('2026-11-04T21:00:00Z');
  let now = midnight - 120000;
  const client = vi.fn(async (day: string) => data(day));
  let store = openRequestState(dir);
  const make = () => new RequestCoordinator({ signal, timeout: 10000, delay: 0, store, client, now: () => now });
  try {
    let requests = make();
    for (const day of [date, nextDate, otherDate]) await requests.request(day, 60000, 'background');
    store.close();
    const db = new DatabaseSync(join(dir, 'request-state.db'));
    const update = db.prepare('UPDATE availability_snapshots SET snapshot=? WHERE date=?');
    update.run('{', nextDate);
    update.run('{"version":2}', otherDate);
    db.close();
    store = openRequestState(dir);
    requests = make();
    expect(requests.snapshot(date, 60000)).toMatchObject({ state: 'stale', receivedAt: midnight - 120000 });
    expect(requests.snapshot(otherDate, 60000).data).toBeUndefined();
    now = midnight;
    requests.keepDates([nextDate, otherDate]);
    expect(store.journal!.load(nextDate).dates.map((row) => row.date)).toEqual([nextDate, otherDate]);
    // After restart, requests execute immediately without waiting for old completedAt
    expect(await requests.request(nextDate, 60000, 'manual')).toMatchObject({ state: 'fresh', httpStatus: 200 });
    expect(client).toHaveBeenCalledTimes(4);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([false, true])('SQLite fail-closed при невдалому записі паузи (оновлення=%s)', async (update) => {
  const dir = mkdtempSync(join(tmpdir(), 'tir-failed-write-'));
  let store = openRequestState(dir);
  const log = vi.fn();
  const client = vi.fn(async (day: string) => {
    if (!update) throw new HttpError('HTTP 429', 429, 720000);
    return data(day);
  });
  const make = () => new RequestCoordinator({ signal, timeout: 10000, delay: 0, store, client, log, respectRetryAfter: true, now: () => start });
  try {
    if (update) store.save({ reason: 'rate_limit', until: start, last429: start - 300000, strikes: 1, successes: 0 });
    const sqlite = new DatabaseSync(join(dir, 'request-state.db'));
    sqlite.exec(`CREATE TRIGGER fail_pause BEFORE INSERT ON tir_pause BEGIN SELECT RAISE(FAIL,'mock write failure'); END;`);
    sqlite.close();
    const requests = make();
    if (!update) {
      const batch = await Promise.allSettled([requests.request(date, 60000, 'background'), requests.request(nextDate, 60000, 'manual')]);
      expect(batch[0]).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('HTTP requests blocked') } });
      expect(batch[1]).toMatchObject({ status: 'fulfilled', value: { recovery: { phase: 'blocked' } } });
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Critical storage write error'));
      expect(client).toHaveBeenCalledTimes(1);
    } else {
      const res = await requests.request(date, 60000, 'background');
      expect(res.state).toBe('fresh');
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('не стирає останню успішну відповідь при збої й обчислює свіжість окремо для дат', async () => {
  let now = start;
  let fail = false;
  const requests = new RequestCoordinator({
    timeout: 1000,
    delay: 0,
    signal,
    now: () => now,
    client: async (day) => {
      if (fail && day === date) throw new HttpError('HTTP 503', 503, 0, true);
      return data(day);
    },
  });
  const original = await requests.request(date, 300000, 'manual');
  now += 100000;
  await requests.request(nextDate, 300000, 'manual');
  now += 200000;
  fail = true;
  expect(await requests.request(date, 300000, 'manual')).toMatchObject({
    state: 'stale',
    data: original.data,
    receivedAt: start,
    attemptedAt: now,
    httpStatus: 503,
    kind: 'server',
  });
  expect((await requests.request(nextDate, 300000, 'manual')).state).toBe('fresh');
});

it('зберігає фактичний HTTP-статус і розрізняє помилки тіла відповіді', async () => {
  const cases = [
    ['text/html', '<html></html>', 'html'],
    ['application/json', '{', 'json'],
    ['application/json', '{}', 'validation'],
  ];
  for (const [type, body, kind] of cases) {
    await expect(fetchDate(date, 1000, signal, async () => new Response(body, { headers: { 'content-type': type } }))).rejects.toMatchObject({
      status: 200,
      kind,
    });
  }
  expect(retryAfter('120', start)).toBe(120000);
  expect(retryAfter(new Date(start + 600000).toUTCString(), start)).toBe(600000);
  expect(retryAfter('2027', start)).toBe(2027000);
  for (const header of [null, '-1', '1.5', 'згодом', '2026-11-27']) expect(retryAfter(header, start)).toBe(0);
});

it('класифікує статуси та транспортні помилки без вигаданого HTTP-коду', async () => {
  for (const [status, kind] of [
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [503, 'server'],
  ] as const) {
    await expect(fetchDate(date, 1000, signal, async () => new Response(null, { status }))).rejects.toMatchObject({ status, kind });
  }
  await expect(
    fetchDate(date, 1000, signal, async () => {
      throw new DOMException('test timeout', 'TimeoutError');
    }),
  ).rejects.toMatchObject({ status: 0, kind: 'timeout', temporary: true });
  await expect(
    fetchDate(date, 1000, signal, async () => {
      throw new TypeError('test network failure');
    }),
  ).rejects.toMatchObject({ status: 0, kind: 'network', temporary: true });
  await expect(
    fetchDate(date, 1000, signal, async () => {
      throw new TypeError('test TLS failure', { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } });
    }),
  ).rejects.toMatchObject({ status: 0, kind: 'tls', temporary: false });
});

it('розрізняє повну відповідь, пропущені інтервали, порожню відповідь і суперечливу суму', () => {
  const full = data(date);
  expect(missingCoverage(full)).toBe(false);
  const partial = { ...full, dilimler: full.dilimler.slice(1) };
  expect(missingCoverage(partial)).toBe(true);
  expect(missingCoverage(partial, (start) => start >= 30)).toBe(false);
  expect(missingCoverage({ ...full, dilimler: [] })).toBe(true);
  expect(contradictoryTotals({ ...full, gunAlinabilir: 0 })).toBe(true);
  expect(contradictoryTotals(full)).toBe(false);
});

it('блокує паралельний запуск у real-режимі та дозволяє його у mock-режимі (IS_REAL=false)', () => {
  const realDir = mkdtempSync(join(tmpdir(), 'tir-lock-real-'));
  const mockDir = mkdtempSync(join(tmpdir(), 'tir-lock-mock-'));
  try {
    vi.stubEnv('IS_REAL', 'true');
    const realPrimary = openRequestState(realDir);
    try {
      expect(() => openRequestState(realDir)).toThrow('collector is already running');
    } finally {
      realPrimary.close();
    }

    vi.stubEnv('IS_REAL', 'false');
    const mockFirst = openRequestState(mockDir);
    const mockSecond = openRequestState(mockDir);
    try {
      mockFirst.journal!.begin(start);
      mockSecond.journal!.begin(start + 10);
      mockFirst.journal!.finish({ date, attemptedAt: start, completedAt: start + 20, success: { data: data(date), at: start + 20, partial: false } });
      mockSecond.journal!.finish({ date: nextDate, attemptedAt: start + 10, completedAt: start + 30, success: { data: data(nextDate), at: start + 30, partial: false } });
    } finally {
      mockSecond.close();
      mockFirst.close();
    }
  } finally {
    rmSync(realDir, { recursive: true, force: true });
    rmSync(mockDir, { recursive: true, force: true });
  }
});

it('виконує bounded exponential backoff (cap 5 хв) із jitter, поважає max(backoff, Retry-After) і скидає лічильник після 200 OK', async () => {
  let now = start;
  let failure: HttpError | undefined = new HttpError('HTTP 503', 503, 0, true);
  let rand = 0.5;
  const client = vi.fn(async (day: string) => {
    if (failure) throw failure;
    return data(day);
  });
  const requests = new RequestCoordinator({
    timeout: 1000,
    delay: 0,
    signal,
    client,
    backoff: true,
    respectRetryAfter: true,
    now: () => now,
    random: () => rand,
  });

  // 10s -> 20s -> 40s -> 80s -> 160s -> 300s -> 300s (cap 5 min)
  const expected = [10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000];
  const errors: HttpError[] = [
    new HttpError('HTTP 503', 503, 0, true),
    new HttpError('HTTP 429', 429, 0),
    new HttpError('HTML page', 200, 0, false, false, 'html'),
    new HttpError('network error', 0, 0, true, false, 'network'),
    new HttpError('HTTP 500', 500, 0, true),
    new HttpError('HTTP 503', 503, 0, true),
    new HttpError('HTTP 503', 503, 0, true),
  ];
  for (let i = 0; i < expected.length; i++) {
    failure = errors[i];
    const res = await requests.request(date, 10_000, 'background');
    expect(res.nextAt).toBe(now + expected[i]);
    now = res.nextAt!;
  }

  // Successful response resets streak back to base interval
  failure = undefined;
  const recovered = await requests.request(date, 10_000, 'background');
  expect(recovered.state).toBe('fresh');
  now = recovered.nextAt!;

  // Jitter -15% (random=0) and +15% (random=1), still capped at 300_000
  failure = new HttpError('HTTP 503', 503, 0, true);
  rand = 0;
  const lowJitter = await requests.request(date, 10_000, 'background');
  expect(lowJitter.nextAt).toBe(now + 8_500);
  now = lowJitter.nextAt!;

  rand = 1;
  const highJitter = await requests.request(date, 10_000, 'background');
  expect(highJitter.nextAt).toBe(now + 23_000);
  now = highJitter.nextAt!;

  // Retry-After larger than backoff wins (streak 3 -> 40s backoff vs 120s Retry-After)
  rand = 0.5;
  failure = new HttpError('HTTP 429', 429, 120_000);
  const retryWins = await requests.request(date, 10_000, 'background');
  expect(retryWins.nextAt).toBe(now + 120_000);
  now = retryWins.nextAt!;

  // Backoff larger than Retry-After wins (streak 4 -> 80s backoff vs 5s Retry-After)
  failure = new HttpError('HTTP 429', 429, 5_000);
  const backoffWins = await requests.request(date, 10_000, 'background');
  expect(backoffWins.nextAt).toBe(now + 80_000);
});

it('вмикає PRAGMA journal_mode=WAL для request-state.db', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tir-wal-'));
  const store = openRequestState(dir, { allowConcurrent: true });
  try {
    const db = new DatabaseSync(join(dir, 'request-state.db'));
    try {
      const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      expect(row.journal_mode.toLowerCase()).toBe('wal');
    } finally {
      db.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
