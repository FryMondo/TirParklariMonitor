import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from '../src/config.js';
import { fallbackDates, istanbulDate, update } from '../src/core.js';
import { formatDuration, Logger } from '../src/logger.js';
import { localSignal, MetricsRecorder } from '../src/metrics.js';
import { classify, contradictoryTotals, missingCoverage } from '../src/model.js';
import { pollConfig } from '../src/poll-config.js';
import { RequestCoordinator } from '../src/request-coordinator.js';
import { openRequestState } from '../src/request-state.js';
import { append, loadState, saveState } from '../src/storage.js';
import { clockMinutes, compare, dateLabel, inScope, markMissing, observations, parseDateInput, parsePeriod, periodExpired, render, type Period, type Snapshot } from '../src/view.js';

function number(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name], n = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(n) || n < min || n > max || raw === '') throw new Error(`${name}: expected an integer from ${min} to ${max}`);
  return n;
}

async function wait(ms: number, signal: AbortSignal): Promise<void> {
  // Node timers overflow above 2^31-1 ms; honor even very long Retry-After values.
  while (ms > 0) {
    const part = Math.min(ms, 2_147_483_647);
    await sleep(part, undefined, { signal });
    ms -= part;
  }
}

function config() {
  const park = process.env.PARK ?? 'hamzabeyli';
  if (park !== 'hamzabeyli') throw new Error('PARK only supports hamzabeyli');
  const verbose = process.env.VERBOSE ?? 'false';
  if (!['true', 'false', '1', '0'].includes(verbose)) throw new Error('VERBOSE: expected true, false, 1, or 0');
  const appConfig = loadConfig();
  return {
    park,
    verbose: verbose === 'true' || verbose === '1',
    days: number('FALLBACK_DAYS', 4, 1, 366),
    retentionDays: number('LOG_RETENTION_DAYS', 30, 1, 3650),
    ...pollConfig(),
    appConfig,
  };
}

function timestamp(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Istanbul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const p = (name: string) => parts.find((x) => x.type === name)!.value;
  return `${p('year')}-${p('month')}-${p('day')}T${p('hour')}:${p('minute')}:${p('second')}+03:00`;
}

async function selectPeriod(days: number, signal: AbortSignal): Promise<Period> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    let date = '';
    while (!signal.aborted) {
      try {
        date = parseDateInput(await rl.question('Enter date (DD.MM.YYYY): ', { signal }));
        const dates = fallbackDates(days, []);
        if (!dates.includes(date)) {
          console.log(`Date is outside the available window: ${dateLabel(dates[0])}-${dateLabel(dates.at(-1)!)}.`);
          continue;
        }
        break;
      } catch (e) {
        if (signal.aborted) throw e;
        console.log(String(e instanceof Error ? e.message : e));
      }
    }
    while (!signal.aborted) {
      try {
        const period = parsePeriod(date, await rl.question('Enter period (HH:mm-HH:mm): ', { signal }));
        if (periodExpired(period, days, new Date())) {
          console.log('Selected date or period is no longer active.');
          continue;
        }
        return period;
      } catch (e) {
        if (signal.aborted) throw e;
        console.log(String(e instanceof Error ? e.message : e));
      }
    }
    throw new Error('Monitoring stopped.');
  } finally {
    rl.close();
  }
}

async function main() {
  const once = process.argv.includes('--once');
  const { periodInterval, appConfig, retentionDays, ...base } = config();
  const controller = new AbortController();
  const c = { ...base, interval: process.argv.includes('--period') ? periodInterval : base.interval };
  const stop = () => {
    console.log('\nMonitoring stopped.');
    controller.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  let period: Period | undefined;
  try {
    if (process.argv.includes('--period')) period = await selectPeriod(c.days, controller.signal);
  } catch (e) {
    if (controller.signal.aborted) return;
    throw e;
  }

  const state = await loadState();
  const logger = new Logger({
    retentionDays,
    level: appConfig.logLevel,
    echoToConsole: c.verbose,
  });
  const metrics = new MetricsRecorder({
    mode: appConfig.isReal ? 'real' : 'mock',
  });
  logger.cleanup();

  let previous: Snapshot | undefined;
  const requestState = openRequestState();
  console.log('Checking Hamzabeyli availability...');

  try {
    logger.info(
      'app',
      `Monitor started (mode: ${appConfig.isReal ? 'real' : 'mock'}, interval: ${formatDuration(c.interval)}, delay: ${c.delay} ms, target: ${appConfig.targetBaseUrl}).`,
    );
    if (process.env.FALLBACK_DATES) {
      logger.warn('app', 'FALLBACK_DATES is no longer used: dates are computed from current Turkey date.');
    }

    const requests = new RequestCoordinator({
      ...c,
      signal: controller.signal,
      store: requestState,
      respectRetryAfter: appConfig.respectRetryAfter,
      backoff: appConfig.isReal,
      logger,
      metrics,
    });

    do {
      if (period && periodExpired(period, c.days, new Date())) {
        console.log('Selected date or period has already passed. Monitoring finished.');
        break;
      }
      const dates = period ? [period.date] : fallbackDates(c.days, []);
      const snapshot: Snapshot = { dates, observations: [], incomplete: false, failed: [] };
      let retryDelay = 0;
      let halted = false;
      let stoppedByTls = false;
      let mockHintPrinted = false;
      let newEvents = 0;

      logger.debug('monitor', `Starting check cycle: ${dates.join(', ')}.`);
      for (let i = 0; i < dates.length && !controller.signal.aborted; i++) {
        if (period && periodExpired(period, c.days, new Date())) break;
        const date = dates[i];
        const result = await requests.request(date, c.interval, once ? 'once' : 'console');
        const data = result.state === 'fresh' || result.state === 'partial' ? result.data : undefined;
        if (!data) {
          snapshot.incomplete = true;
          snapshot.failed.push(date);
          if (!appConfig.isReal && result.error?.includes('ECONNREFUSED') && !mockHintPrinted) {
            mockHintPrinted = true;
            console.error(result.error);
          }
          if (result.state === 'rate_limited') {
            halted = true;
            retryDelay = Math.max(0, result.nextAt! - Date.now());
            if (!previous?.failed.length) {
              console.log(`Service rate-limited requests. Next attempt in ${formatDuration(retryDelay)}.`);
            }
            logger.warn('http', `Rate limited: next attempt in ${formatDuration(retryDelay)}.`);
          }
          if (result.kind === 'tls') {
            stoppedByTls = true;
            console.error(`TLS certificate verification failed. ${result.error ?? ''}`);
            logger.error('http', `TLS certificate verification failed (${result.error ?? 'certificate error'}). Monitoring stopped.`);
          }
          if (result.kind === 'unauthorized' || result.kind === 'forbidden' || result.kind === 'html' || result.kind === 'content_type') {
            const waitMs = Math.max(0, (result.nextAt ?? Date.now() + c.interval) - Date.now());
            logger.warn('http', `${date}: protection page or access restriction (${result.kind}) - next attempt in ${formatDuration(waitMs)}.`);
          }
          if (halted || stoppedByTls) {
            snapshot.failed.push(...dates.slice(i + 1));
            break;
          }
        }
        if (data) {
          const checkedAt = new Date();
          const contradictory = contradictoryTotals(data);
          const current = observations(date, contradictory ? [] : data.dilimler, checkedAt, period);
          const floor = date === istanbulDate(checkedAt) ? clockMinutes(checkedAt) : -1;
          const partial = contradictory || missingCoverage(data, (start, end) => start > floor && (!period || (start < period.end && end > period.start)));
          const daySnapshot: Snapshot = {
            dates: [date],
            observations: [...current],
            failed: partial ? [date] : [],
            incomplete: partial || current.some((o) => o.count === null),
          };
          for (const old of markMissing(previous, daySnapshot, checkedAt, period)) {
            logger.warn('monitor', `${old.date} ${old.slot.baslangic}-${old.slot.bitis}: slot missing from response; state unknown.`);
          }
          snapshot.observations.push(...daySnapshot.observations);
          if (daySnapshot.incomplete) snapshot.incomplete = true;
          if (partial) snapshot.failed.push(date);
          const messages: string[] = [];
          const hadBaseline = Object.keys(state.slots).some((key) => key.startsWith(`${c.park}|${date}|`));
          const events = daySnapshot.incomplete
            ? []
            : update(
                state,
                c.park,
                date,
                current.map((o) => o.slot),
                (m) => messages.push(m),
                (m) => logger.debug('monitor', m),
              );
          for (const message of messages) logger.info('monitor', message);
          await saveState(state);
          for (const event of events) {
            if (!previous && hadBaseline) continue;
            if (event.type === 'AVAILABLE_NEW' || event.type === 'AVAILABLE_RETURNED') {
              const wasObserved = previous?.observations.some(
                (o) => o.date === date && o.slot.baslangic === event.slot.baslangic && o.slot.bitis === event.slot.bitis && o.count !== null,
              );
              const uncertain =
                previous &&
                previous.dates.includes(date) &&
                (!wasObserved ||
                  previous.failed.includes(date) ||
                  previous.observations.some((o) => o.date === date && o.count === null) ||
                  daySnapshot.incomplete);
              if (uncertain) {
                logger.debug('monitor', `${date} ${event.slot.baslangic}: change after incomplete data is not confirmed.`);
                continue;
              }
              localSignal(metrics);
              const s = event.slot;
              const line = `${timestamp()} | Hamzabeyli | ${date} | ${s.baslangic}-${s.bitis} | available=${s.kalan} | ${event.type}`;
              await append('data/available_slots.txt', line);
              if (event.type === 'AVAILABLE_NEW') {
                logger.info('monitor', `${date} ${s.baslangic}-${s.bitis}: spots appeared (0 -> ${s.kalan}).`);
                metrics.count('slots_detected_total', 1, { date, event: 'new' });
              } else {
                logger.info('monitor', `${date} ${s.baslangic}-${s.bitis}: spots returned (0 -> ${s.kalan}).`);
                metrics.count('slots_detected_total', 1, { date, event: 'returned' });
              }
              newEvents++;
            } else if (event.type === 'AVAILABLE_GONE') {
              const comparable =
                !previous ||
                (previous.observations.some(
                  (o) => o.date === date && o.slot.baslangic === event.slot.baslangic && o.slot.bitis === event.slot.bitis && o.count !== null,
                ) &&
                  !previous.observations.some((o) => o.date === date && o.count === null) &&
                  !daySnapshot.incomplete);
              if (comparable) {
                logger.info('monitor', `${date} ${event.slot.baslangic}-${event.slot.bitis}: spots sold out.`);
              }
            }
          }
        }
      }

      if (controller.signal.aborted) break;
      if (period && periodExpired(period, c.days, new Date())) {
        console.log('Selected date or period has already passed. Monitoring finished.');
        break;
      }
      const finishedAt = new Date();
      if (!period && dates.join(',') !== fallbackDates(c.days, [], finishedAt).join(',')) {
        logger.info('monitor', 'Turkey date changed during check; starting a new cycle.');
        continue;
      }
      snapshot.observations = snapshot.observations.filter((o) => inScope(o.date, o.slot, finishedAt, period));
      for (const old of markMissing(previous, snapshot, finishedAt, period)) {
        logger.warn('monitor', `${old.date} ${old.slot.baslangic}-${old.slot.bitis}: slot missing from response; state unknown.`);
      }
      const { changed, changes } = compare(previous, snapshot);
      for (const change of changes.filter((x) => x.before > 0 && x.after > x.before)) {
        localSignal(metrics);
        const line = `${timestamp()} | Hamzabeyli | ${change.date} | ${change.slot.baslangic}-${change.slot.bitis} | ${change.before} -> ${change.after} | AVAILABLE_INCREASE`;
        await append('data/available_slots.txt', line);
        logger.info(
          'monitor',
          `${change.date} ${change.slot.baslangic}-${change.slot.bitis}: spot count increased (${change.before} -> ${change.after}).`,
        );
        metrics.count('slots_detected_total', 1, { date: change.date, event: 'increase' });
        newEvents++;
      }
      if (changed) console.log(render(snapshot, new Date(), !previous, period, changes));

      const okCount = dates.length - snapshot.failed.length;
      const freeObs = snapshot.observations.filter((o) => o.count !== null && o.count > 0);
      const freeSlots = freeObs.length;
      const freePlaces = freeObs.reduce((sum, o) => sum + o.count!, 0);
      logger.info(
        'monitor',
        `Summary: checked ${okCount}/${dates.length}; ok=${okCount}, errors=${snapshot.failed.length}; open_slots=${freeSlots}, open_spots=${freePlaces}, new_events=${newEvents}.`,
      );

      previous = snapshot;
      if (once || stoppedByTls) {
        if (snapshot.failed.length) process.exitCode = 1;
        break;
      }
      let delay = halted ? retryDelay : c.interval;
      if (period) {
        const midnight = Date.parse(`${period.date}T00:00:00+03:00`);
        delay = Math.min(delay, Math.max(0, midnight + period.end * 60000 - Date.now()));
      }
      if (halted) logger.info('monitor', `Next check in ${formatDuration(delay)}.`);
      await wait(delay, controller.signal);
    } while (!controller.signal.aborted);
  } catch (e) {
    if (!controller.signal.aborted) throw e;
  } finally {
    requestState.close();
    logger.info('app', 'Monitor stopped.');
  }
}

main().catch((e) => {
  console.error(`Fatal error: ${String(e)}`);
  process.exitCode = 1;
});
