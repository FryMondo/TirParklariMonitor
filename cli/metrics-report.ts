import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { summarize, type MetricMode, type MetricRecord } from '../src/metrics.js';

export type ParsedMetricsArgs = {
  file: string;
  last: boolean;
  mode?: MetricMode;
  sinceMs?: number;
  sinceRaw?: string;
  help: boolean;
};

export function parseSinceDuration(raw: string): number {
  const match = /^(\d+)(s|m|h|d)$/i.exec(raw.trim());
  if (!match) {
    throw new Error(`Некоректний формат --since "${raw}". Очікується наприклад 30m, 1h, 24h або 7d.`);
  }
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Некоректне значення --since "${raw}".`);
  }
  const multipliers: Record<string, number> = {
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  };
  return amount * multipliers[unit];
}

export function parseArgs(argv: string[]): ParsedMetricsArgs {
  const result: ParsedMetricsArgs = {
    file: 'logs/metrics.jsonl',
    last: false,
    help: false,
  };
  let positionalSeen = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
      continue;
    }
    if (arg === '--last') {
      result.last = true;
      continue;
    }
    if (arg === '--mode' || arg.startsWith('--mode=')) {
      const value = arg === '--mode' ? argv[++i] : arg.slice('--mode='.length);
      if (value !== 'mock' && value !== 'real') {
        throw new Error(`Некоректний --mode "${value ?? ''}". Дозволено: mock або real.`);
      }
      result.mode = value;
      continue;
    }
    if (arg === '--since' || arg.startsWith('--since=')) {
      const value = arg === '--since' ? argv[++i] : arg.slice('--since='.length);
      if (!value) throw new Error('Не вказано значення для --since (наприклад, --since 1h).');
      result.sinceRaw = value;
      result.sinceMs = parseSinceDuration(value);
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Невідомий аргумент "${arg}".`);
    }
    if (!positionalSeen) {
      result.file = arg;
      positionalSeen = true;
    }
  }
  return result;
}

export function readMetrics(filePath: string): MetricRecord[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, 'utf8');
  const records: MetricRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<MetricRecord>;
      if (
        typeof parsed.ts === 'string' &&
        typeof parsed.session === 'string' &&
        (parsed.mode === 'mock' || parsed.mode === 'real') &&
        (parsed.type === 'timing' || parsed.type === 'counter') &&
        typeof parsed.name === 'string' &&
        typeof parsed.value === 'number' &&
        Number.isFinite(parsed.value)
      ) {
        records.push(parsed as MetricRecord);
      }
    } catch {
      // Ignore interrupted trailing writes.
    }
  }
  return records;
}

export function filterMetrics(
  records: MetricRecord[],
  filters: { last?: boolean; mode?: MetricMode; sinceMs?: number; now?: number },
): MetricRecord[] {
  const cutoff = filters.sinceMs !== undefined ? (filters.now ?? Date.now()) - filters.sinceMs : undefined;
  let filtered = records.filter((r) => {
    if (filters.mode && r.mode !== filters.mode) return false;
    if (cutoff !== undefined) {
      const tsMs = Date.parse(r.ts);
      if (Number.isNaN(tsMs) || tsMs < cutoff) return false;
    }
    return true;
  });

  if (filters.last && filtered.length > 0) {
    const lastSession = filtered.at(-1)!.session;
    filtered = filtered.filter((r) => r.session === lastSession);
  }
  return filtered;
}

export type TimingRow = {
  name: string;
  count: number;
  min: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
};

export type ReportSummary = {
  sessions: string[];
  modes: MetricMode[];
  fromTs?: string;
  toTs?: string;
  http: { total: number; ok: number; successRatePct: number; byKind: Record<string, number> };
  slotsDetected: { total: number; byEvent: Record<string, number> };
  bookingAttempts: { total: number; byOutcome: Record<string, number> };
  turnstileEvents: { total: number; byStageResult: Record<string, number> };
  telegramDeliveries: { total: number; byResult: Record<string, number> };
};

const round2 = (n: number) => Number(n.toFixed(2));

export function buildReport(records: MetricRecord[]): { timingRows: TimingRow[]; summary: ReportSummary } {
  const timingGroups = new Map<string, number[]>();
  const sessions = new Set<string>();
  const modes = new Set<MetricMode>();

  const httpByKind: Record<string, number> = {};
  const slotsByEvent: Record<string, number> = {};
  const attemptsByOutcome: Record<string, number> = {};
  const turnstileByStageResult: Record<string, number> = {};
  const telegramByResult: Record<string, number> = {};

  let httpTotal = 0;
  let httpOk = 0;
  let slotsTotal = 0;
  let attemptsTotal = 0;
  let turnstileTotal = 0;
  let telegramTotal = 0;

  for (const r of records) {
    sessions.add(r.session);
    modes.add(r.mode);
    if (r.type === 'timing') {
      const list = timingGroups.get(r.name) ?? [];
      list.push(r.value);
      timingGroups.set(r.name, list);
      continue;
    }
    const v = r.value;
    if (r.name === 'http_requests_total') {
      httpTotal += v;
      const kind = String(r.tags?.kind ?? 'unknown');
      httpByKind[kind] = (httpByKind[kind] ?? 0) + v;
      if (kind === 'ok') httpOk += v;
    } else if (r.name === 'slots_detected_total') {
      slotsTotal += v;
      const event = String(r.tags?.event ?? 'unknown');
      slotsByEvent[event] = (slotsByEvent[event] ?? 0) + v;
    } else if (r.name === 'booking_attempts_total') {
      attemptsTotal += v;
      const outcome = String(r.tags?.outcome ?? 'unknown');
      attemptsByOutcome[outcome] = (attemptsByOutcome[outcome] ?? 0) + v;
    } else if (r.name === 'turnstile_events_total') {
      turnstileTotal += v;
      const stage = String(r.tags?.stage ?? 'unknown');
      const res = String(r.tags?.result ?? 'unknown');
      const key = `${stage}:${res}`;
      turnstileByStageResult[key] = (turnstileByStageResult[key] ?? 0) + v;
    } else if (r.name === 'telegram_deliveries_total') {
      telegramTotal += v;
      const res = String(r.tags?.result ?? 'unknown');
      telegramByResult[res] = (telegramByResult[res] ?? 0) + v;
    }
  }

  const timingRows: TimingRow[] = [];
  for (const [name, samples] of timingGroups) {
    const stats = summarize(samples);
    if (stats.count === 0) continue;
    timingRows.push({
      name,
      count: stats.count,
      min: round2(stats.min!),
      mean: round2(stats.mean!),
      p50: round2(stats.p50!),
      p95: round2(stats.p95!),
      p99: round2(stats.p99!),
      max: round2(stats.max!),
    });
  }

  return {
    timingRows,
    summary: {
      sessions: [...sessions],
      modes: [...modes],
      fromTs: records[0]?.ts,
      toTs: records.at(-1)?.ts,
      http: {
        total: httpTotal,
        ok: httpOk,
        successRatePct: httpTotal > 0 ? round2((httpOk / httpTotal) * 100) : 0,
        byKind: httpByKind,
      },
      slotsDetected: { total: slotsTotal, byEvent: slotsByEvent },
      bookingAttempts: { total: attemptsTotal, byOutcome: attemptsByOutcome },
      turnstileEvents: { total: turnstileTotal, byStageResult: turnstileByStageResult },
      telegramDeliveries: { total: telegramTotal, byResult: telegramByResult },
    },
  };
}

function formatMap(map: Record<string, number>): string {
  const entries = Object.entries(map);
  return entries.length ? entries.map(([k, v]) => `${k}=${v}`).join(', ') : '—';
}

export function runCli(argv: string[]): void {
  const args = parseArgs(argv);
  if (args.help) {
    console.log('Використання: npm run metrics -- [шлях] [--last] [--mode mock|real] [--since 1h|24h]');
    return;
  }
  if (!existsSync(args.file)) {
    console.log(`Файл метрик "${args.file}" ще не створено.`);
    return;
  }
  const all = readMetrics(args.file);
  const filtered = filterMetrics(all, args);
  if (!filtered.length) {
    const active = [
      args.last ? '--last' : null,
      args.mode ? `--mode=${args.mode}` : null,
      args.sinceRaw ? `--since=${args.sinceRaw}` : null,
    ].filter(Boolean);
    console.log(`Метрик за заданими фільтрами (${active.length ? active.join(', ') : 'без фільтрів'}) не знайдено.`);
    return;
  }

  const { timingRows, summary } = buildReport(filtered);
  console.log(
    `Файл: ${args.file} | Сесії: ${summary.sessions.join(', ')} | Режим: ${summary.modes.join(', ')} | Період: ${summary.fromTs} .. ${summary.toTs}`,
  );
  if (timingRows.length) {
    console.log('\nТаймери (мс):');
    console.table(timingRows);
  }
  console.log('\nПідсумок сесії / лічильники:');
  console.table([
    {
      metric: 'http_requests_total',
      total: summary.http.total,
      details: `успішних: ${summary.http.ok} (${summary.http.successRatePct}%), ${formatMap(summary.http.byKind)}`,
    },
    {
      metric: 'slots_detected_total',
      total: summary.slotsDetected.total,
      details: formatMap(summary.slotsDetected.byEvent),
    },
    {
      metric: 'booking_attempts_total',
      total: summary.bookingAttempts.total,
      details: formatMap(summary.bookingAttempts.byOutcome),
    },
    {
      metric: 'turnstile_events_total',
      total: summary.turnstileEvents.total,
      details: formatMap(summary.turnstileEvents.byStageResult),
    },
    {
      metric: 'telegram_deliveries_total',
      total: summary.telegramDeliveries.total,
      details: formatMap(summary.telegramDeliveries.byResult),
    },
  ]);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    runCli(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}
