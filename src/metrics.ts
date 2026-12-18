import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bookingPageUrl, isReal } from './config.js';
import { formatIsoIstanbul } from './logger.js';

export type MetricMode = 'real' | 'mock';
export type MetricTags = Record<string, string | number | boolean>;
export type MetricRecord = {
  ts: string;
  session: string;
  mode: MetricMode;
  type: 'timing' | 'counter';
  name: string;
  value: number;
  tags?: MetricTags;
};

export type MetricsRecorderOptions = {
  dir?: string;
  file?: string;
  mode?: MetricMode;
  session?: string;
  now?: () => Date;
};

export class MetricsRecorder {
  readonly file: string;
  readonly mode: MetricMode;
  readonly session: string;
  private readonly now: () => Date;
  private dirReady = false;

  constructor(options: MetricsRecorderOptions = {}) {
    this.file = options.file ?? join(options.dir ?? 'logs', 'metrics.jsonl');
    this.mode = options.mode ?? (isReal() ? 'real' : 'mock');
    this.session = options.session ?? `s_${randomBytes(2).toString('hex')}`;
    this.now = options.now ?? (() => new Date());
  }

  private write(record: MetricRecord): void {
    if (!this.dirReady) {
      mkdirSync(dirname(this.file), { recursive: true });
      this.dirReady = true;
    }
    appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8');
  }

  timing(name: string, ms: number, tags?: MetricTags, now = this.now()): void {
    if (!Number.isFinite(ms)) return;
    const record: MetricRecord = {
      ts: formatIsoIstanbul(now),
      session: this.session,
      mode: this.mode,
      type: 'timing',
      name,
      value: Number(ms.toFixed(3)),
    };
    if (tags && Object.keys(tags).length > 0) record.tags = tags;
    this.write(record);
  }

  count(name: string, delta = 1, tags?: MetricTags, now = this.now()): void {
    if (!Number.isFinite(delta)) return;
    const record: MetricRecord = {
      ts: formatIsoIstanbul(now),
      session: this.session,
      mode: this.mode,
      type: 'counter',
      name,
      value: delta,
    };
    if (tags && Object.keys(tags).length > 0) record.tags = tags;
    this.write(record);
  }
}

export function notice(env: NodeJS.ProcessEnv = process.env): string {
  return '\nHamzabeyli · Місце не зарезервоване. Доступність може змінитися.\n' + bookingPageUrl(env);
}

export function cliNotice(env: NodeJS.ProcessEnv = process.env): string {
  return '\nHamzabeyli | Spot is not reserved. Availability may change.\n' + bookingPageUrl(env);
}

export function metric(name: string, ms: number): string {
  return 'metric ' + JSON.stringify({ name, ms: Number(ms.toFixed(3)) });
}

export function localSignal(target?: MetricsRecorder | ((line: string) => void)): void {
  if (!['true', '1'].includes(process.env.LOCAL_SOUND ?? '')) return;
  const start = performance.now();
  process.stdout.write('\x07');
  const elapsed = performance.now() - start;
  if (target instanceof MetricsRecorder) {
    target.timing('local_notification_ms', elapsed);
  } else if (target) {
    target(metric('local_notification_ms', elapsed));
  }
}

export function summarize(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  if (!sorted.length) return { count: 0 };
  const percentile = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  return {
    count: sorted.length,
    min: sorted[0],
    max: sorted.at(-1)!,
    mean: sorted.reduce((a, b) => a + b, 0) / sorted.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
  };
}
