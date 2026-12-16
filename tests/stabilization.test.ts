import { it, expect, vi } from 'vitest';
import { summarize } from '../src/metrics.js';
import { dateRange, RangeSchedule, challengeFailure } from '../src/booking/diagnostics.js';
import { RequestCoordinator } from '../src/request-coordinator.js';
import { openRequestState } from '../src/request-state.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '../src/http.js';

it('summarizes measured samples and handles missing error codes', () => {
  expect(summarize([1, 7, 2, 4])).toEqual({ count: 4, min: 1, max: 7, mean: 3.5, p50: 2, p95: 7, p99: 7 });
  expect(challengeFailure('https://challenges.cloudflare.com/a', '[Cloudflare Turnstile] Error: 123456')).toBe('123456');
  expect(challengeFailure('https://challenges.cloudflare.com/a', 'Turnstile failed')).toBe('unknown');
  expect(challengeFailure('https://example.com', 'Error 123456')).toBeUndefined();
});

it.each([1, 2])('shares six GET starts across %i dates', async (n) => {
  let now = 1000;
  const window = ['2026-11-28', '2026-11-29'];
  const schedule = new RangeSchedule(dateRange(n === 1 ? '28.11.2026' : '28.11.2026..29.11.2026'), 10000, () => now);
  const client = vi.fn(async (day: string) => ({
    gun: day,
    dilimDakika: 30,
    gunKalan: 0,
    gunAlinabilir: 0,
    gunKapasite: 0,
    dilimler: [],
    sunucuZamani: '',
  }));
  const requests = new RequestCoordinator({ delay: 1000, timeout: 10000, client, signal: new AbortController().signal, now: () => now });
  for (let tick = 0; tick < 60; tick++, now += 1000) {
    const date = schedule.take(window);
    if (date) {
      await requests.request(date, 10000, 'console');
      schedule.complete();
    }
  }
  expect(client.mock.calls.map(([d]) => d)).toEqual(Array.from({ length: 6 }, (_, i) => window[i % n]));
});

it('does not permanently stop after repeated 429s and allows immediate request on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tir-stop-'));
  let store = openRequestState(dir);
  let now = 1800000000000;
  const client = vi.fn(async () => {
    throw new HttpError('429', 429, 7200000);
  });
  const make = () => new RequestCoordinator({ delay: 0, timeout: 10000, store, client, signal: new AbortController().signal, now: () => now });
  try {
    let coordinator = make();
    for (let i = 0; i < 3; i++) {
      const res = await coordinator.request('2027-01-20', 10000, 'background');
      expect(res.recovery?.phase).toBe('normal');
      now += 10000;
    }
    store.close();
    store = openRequestState(dir);
    coordinator = make();
    const afterRestart = await coordinator.request('2027-01-20', 10000, 'manual');
    expect(afterRestart.recovery?.phase).toBe('normal');
    expect(client).toHaveBeenCalledTimes(4);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
