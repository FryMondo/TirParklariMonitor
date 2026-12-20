import { setTimeout as sleep } from 'node:timers/promises';
import type { LogLevel } from './config.js';
import { istanbulDate } from './core.js';
import { fetchDate, HttpError, type AvailabilityData } from './http.js';
import { formatDuration, type LogComponent, type Logger } from './logger.js';
import { type MetricsRecorder } from './metrics.js';
import { classify, contradictoryTotals, missingCoverage } from './model.js';
import { placeWord } from './view.js';

const MAX_DATE = 8_640_000_000_000_000;
const DEFAULT_BACKOFF_MAX_MS = 300_000;
const DEFAULT_BACKOFF_JITTER = 0.15;

function isBackoffError(error: HttpError): boolean {
  return (
    error.status === 429 ||
    error.status >= 500 ||
    error.kind === 'rate_limit' ||
    error.kind === 'server' ||
    error.kind === 'html' ||
    error.kind === 'network' ||
    error.kind === 'timeout'
  );
}

export type Pause = {
  reason: 'rate_limit' | 'protection' | 'tls';
  until: number;
  last429: number;
  gapAt?: number;
  stopped?: boolean;
  strikes: number;
  successes: number;
};

type Success = { data: AvailabilityData; at: number; partial: boolean };
type Failure = { error: HttpError; retryAt: number; count: number };
export type StoredDate = { date: string; success?: Success; failure?: Failure; attemptedAt: number; completedAt: number };

export type PauseStore = {
  recordLimit?(at: number): number;
  load(): Pause | undefined;
  save(pause: Pause | undefined): void;
  journal?: {
    load(today: string): { dates: StoredDate[]; lastStart?: number; recoveredInFlight?: boolean };
    begin(at: number): void;
    finish(entry: StoredDate): void;
    prune(today: string): void;
  };
};

export type Recovery = {
  phase: 'normal' | 'cooldown' | 'probe' | 'blocked' | 'stopped';
  steps: number;
  total: number;
  nextAt?: number;
  reason?: Pause['reason'];
};

export type Reason = 'manual' | 'background' | 'console' | 'once';

export type Result = {
  data?: AvailabilityData;
  state?: 'fresh' | 'partial' | 'stale' | 'missing' | 'rate_limited';
  receivedAt?: number;
  attemptedAt?: number;
  completedAt?: number;
  nextAt?: number;
  error?: string;
  httpStatus?: number;
  kind?: HttpError['kind'];
  gapAt?: number;
  restored?: boolean;
  recovery?: Recovery;
};

export type Outcome = Result & { date: string; completedAt: number };

type Entry = {
  success?: Success;
  failure?: Failure;
  attemptedAt?: number;
  completedAt?: number;
  gapAt?: number;
  restored?: boolean;
  backoffFailures?: number;
};

type Options = {
  timeout: number;
  delay: number;
  signal: AbortSignal;
  store?: PauseStore;
  respectRetryAfter?: boolean;
  backoff?: boolean;
  backoffMaxMs?: number;
  backoffJitter?: number;
  random?: () => number;
  logger?: Logger;
  metrics?: MetricsRecorder;
  log?: (line: string) => void;
  client?: typeof fetchDate;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<unknown>;
};

export class RequestCoordinator {
  private readonly cache = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<Result>>();
  private readonly lastAttemptByDate = new Map<string, number>();
  private queue = Promise.resolve();
  private lastStart = -Infinity;
  private pause?: Pause;
  private globalGapAt = -Infinity;
  private storageBlocked = false;
  private storedDay?: string;
  private readonly listeners = new Set<(outcome: Outcome) => void>();
  private readonly now: () => number;
  private readonly wait: NonNullable<Options['wait']>;
  private readonly random: () => number;
  readonly stats = { requests: 0, successes: 0, limited: 0, errors: 0, cacheHits: 0, deduplicated: 0 };

  constructor(private readonly options: Options) {
    // Do not restore old pauses or lastStart on restart: the first request must execute immediately.
    this.pause = undefined;
    this.globalGapAt = -Infinity;
    this.now = options.now ?? Date.now;
    this.wait = options.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }));
    this.random = options.random ?? Math.random;
    const journal = options.store?.journal;
    if (journal) {
      this.storedDay = istanbulDate(new Date(this.now()));
      const loaded = journal.load(this.storedDay);
      if (loaded.recoveredInFlight) {
        this.logMessage('warn', 'http', 'Previous request ended abnormally - in_flight lock automatically cleared.');
      }
      for (const { date, success } of loaded.dates) {
        if (success) {
          // Keep cached payload for display before the first GET, without completedAt/failure so dateDueAt() is 0.
          this.cache.set(this.key(date), { success, restored: true });
        }
      }
    }
  }

  private key(date: string) {
    return `hamzabeyli|${date}`;
  }

  private logMessage(level: LogLevel, component: LogComponent, message: string) {
    if (this.options.logger) {
      this.options.logger.log(level, component, message, new Date(this.now()));
    } else if (level !== 'debug') {
      this.options.log?.(`[${level.toUpperCase()}] [${component}] ${message}`);
    } else {
      this.options.log?.(`[DEBUG] [${component}] ${message}`);
    }
  }

  private setPause(pause: Pause | undefined) {
    this.persist('pause', () => this.options.store?.save(pause));
    this.pause = pause;
  }

  private persist(operation: string, write: () => void) {
    try {
      write();
    } catch {
      this.storageBlocked = true;
      this.logMessage('error', 'http', `Critical storage write error (${operation}) - HTTP requests blocked.`);
      throw new Error('Critical TirParklari storage error. HTTP requests blocked.');
    }
  }

  onOutcome(listener: (outcome: Outcome) => void) {
    this.listeners.add(listener);
  }

  browserRateLimit(retryAfterMs: number) {
    const now = this.now();
    const strikes = (this.pause?.strikes ?? 0) + 1;
    this.globalGapAt = now;
    if (this.options.respectRetryAfter && retryAfterMs > 0) {
      this.setPause({
        reason: 'rate_limit',
        last429: now,
        gapAt: now,
        strikes,
        successes: 0,
        until: Math.min(MAX_DATE, Math.max(this.pause?.until ?? 0, now + retryAfterMs)),
      });
    }
  }

  private pruneStoredDates() {
    if (!this.options.store?.journal || this.storageBlocked) return;
    const today = istanbulDate(new Date(this.now()));
    if (today === this.storedDay) return;
    this.persist('prune', () => this.options.store!.journal!.prune(today));
    this.storedDay = today;
  }

  keepDates(dates: readonly string[]) {
    this.pruneStoredDates();
    const keys = new Set(dates.map((date) => this.key(date)));
    for (const key of this.cache.keys()) if (!keys.has(key) && !this.pending.has(key)) this.cache.delete(key);
  }

  nextAt(date: string, interval: number): number {
    if (this.storageBlocked) return Infinity;
    const activePauseUntil = this.pause && this.now() < this.pause.until ? this.pause.until : 0;
    return Math.max(this.dateDueAt(date, interval), activePauseUntil);
  }

  dateDueAt(date: string, interval: number): number {
    const entry = this.cache.get(this.key(date));
    return entry?.failure?.retryAt ?? (entry?.completedAt === undefined ? 0 : entry.completedAt + interval);
  }

  snapshot(date: string, interval: number): Result {
    const entry = this.cache.get(this.key(date));
    const now = this.now();
    const activePause = this.pause && now < this.pause.until ? this.pause : undefined;
    const limited = activePause?.reason === 'rate_limit';
    const success = entry?.success;
    const current = success && !entry.restored && !entry.failure && now < success.at + interval && success.at > this.globalGapAt;
    const phase: Recovery['phase'] = this.storageBlocked ? 'blocked' : activePause ? 'cooldown' : 'normal';
    return {
      data: success?.data,
      state: limited ? 'rate_limited' : current ? (success.partial ? 'partial' : 'fresh') : success ? 'stale' : 'missing',
      receivedAt: success?.at,
      attemptedAt: entry?.attemptedAt,
      completedAt: entry?.completedAt,
      error: entry?.failure?.error.message,
      kind: entry?.failure?.error.kind ?? (activePause?.reason === 'tls' ? 'tls' : activePause?.reason === 'protection' ? 'forbidden' : undefined),
      httpStatus: entry?.failure ? entry.failure.error.status || undefined : success?.data.httpStatus ?? (success ? 200 : undefined),
      nextAt: this.nextAt(date, interval),
      gapAt: Math.max(entry?.gapAt ?? -Infinity, this.globalGapAt),
      restored: entry?.restored,
      recovery: {
        phase,
        steps: 0,
        total: 0,
        reason: activePause?.reason,
        nextAt: activePause && !this.storageBlocked ? Math.max(this.nextAt(date, interval), this.lastStart + this.options.delay) : undefined,
      },
    };
  }

  request(date: string, interval: number, reason: Reason): Promise<Result> {
    const key = this.key(date);
    const existing = this.pending.get(key);
    if (existing) {
      this.stats.deduplicated++;
      this.logMessage('debug', 'http', `${date}: request deduplicated with in-flight request (${reason}).`);
      return existing;
    }
    const cached = this.snapshot(date, interval);
    const now = this.now();
    if (now < cached.nextAt!) {
      const waitSec = Math.max(1, Math.ceil((cached.nextAt! - now) / 1000));
      if (cached.state === 'fresh' || cached.state === 'partial') {
        this.stats.cacheHits++;
        this.logMessage('debug', 'http', `${date}: cache hit (${reason}), next refresh in ${waitSec} s.`);
      } else {
        this.logMessage('debug', 'http', `${date}: interval still active, next check in ${waitSec} s.`);
      }
      return Promise.resolve(cached);
    }
    const queued = performance.now();
    const task = this.queue.then(() => this.execute(date, interval, reason, queued));
    const shared = task.finally(() => this.pending.delete(key));
    this.pending.set(key, shared);
    this.queue = shared.then(() => {}, () => {});
    return shared;
  }

  private async execute(date: string, interval: number, reason: Reason, queued: number): Promise<Result> {
    const { signal, delay, timeout, metrics } = this.options;
    signal.throwIfAborted();
    if (this.now() < this.nextAt(date, interval)) return this.snapshot(date, interval);
    const spacing = this.lastStart + delay - this.now();
    if (spacing > 0) await this.wait(spacing, signal);
    signal.throwIfAborted();
    if (this.now() < this.nextAt(date, interval)) return this.snapshot(date, interval);

    this.pruneStoredDates();
    const key = this.key(date);
    const entry = this.cache.get(key) ?? {};
    const started = this.now();
    const prevAttempt = this.lastAttemptByDate.get(date);
    if (prevAttempt !== undefined) {
      const actualMs = started - prevAttempt;
      metrics?.timing('poll_interval_actual_ms', actualMs, { date, target_ms: interval }, new Date(started));
      metrics?.timing('poll_drift_ms', actualMs - interval, { date, target_ms: interval }, new Date(started));
    }
    this.lastAttemptByDate.set(date, started);

    this.persist('begin', () => this.options.store?.journal?.begin(started));
    this.lastStart = started;
    entry.attemptedAt = started;
    this.cache.set(key, entry);
    this.stats.requests++;
    this.logMessage('debug', 'http', `${date}: sending request (${entry.failure ? 'retry' : reason}).`);

    const requestStart = performance.now();
    metrics?.timing('request_queue_wait_ms', requestStart - queued, { date }, new Date(started));
    let schemaMs = 0;
    let data: AvailabilityData | undefined;
    try {
      data =
        this.options.client && this.options.client !== fetchDate
          ? await this.options.client(date, timeout, signal)
          : await fetchDate(date, timeout, signal, fetch, (ms) => {
              schemaMs = ms;
            });
    } catch (cause) {
      if (signal.aborted) throw cause;
      metrics?.timing('availability_request_ms', performance.now() - requestStart - schemaMs, { date, status: cause instanceof HttpError ? cause.status : 0 });
      this.recordFailure(date, entry, started, interval, cause);
    }

    if (data) {
      const status = data.httpStatus ?? 200;
      metrics?.timing('availability_request_ms', performance.now() - requestStart - schemaMs, { date, status });
      const completed = this.now();
      const validationStart = performance.now();
      const contradictory = contradictoryTotals(data);
      const incomplete = contradictory || missingCoverage(data);
      const partial = incomplete || data.dilimler.some((slot) => classify(slot) === 'UNKNOWN');
      metrics?.timing('response_validation_ms', performance.now() - validationStart + schemaMs, { date }, new Date(completed));
      metrics?.count('http_requests_total', 1, { status, kind: 'ok' }, new Date(completed));

      entry.success = { data, at: completed, partial };
      entry.completedAt = completed;
      entry.failure = undefined;
      entry.backoffFailures = 0;
      entry.restored = false;
      this.stats.successes++;
      if (this.pause) {
        this.setPause(undefined);
      }

      const availableSlots = contradictory ? [] : data.dilimler.filter((s) => classify(s) === 'AVAILABLE');
      const totalPlaces = availableSlots.reduce((sum, s) => sum + s.kalan, 0);
      const elapsed = formatDuration(Math.max(0, completed - started));
      const suffix = contradictory ? ' (contradictory totals)' : partial ? ' (partial data)' : '';
      if (availableSlots.length === 0) {
        this.logMessage('info', 'http', `${date}: checked in ${elapsed} - no available spots.${suffix}`);
      } else {
        this.logMessage(
          'info',
          'http',
          `${date}: checked in ${elapsed} - available slots: ${availableSlots.length} (${totalPlaces} ${placeWord(totalPlaces)}).${suffix}`,
        );
      }
    }

    const completedAt = entry.completedAt!;
    this.persist('finish', () =>
      this.options.store?.journal?.finish({
        date,
        attemptedAt: started,
        completedAt,
        success: entry.success,
        failure: entry.failure,
      }),
    );
    const snapshot = this.snapshot(date, interval);
    const result: Result = data ? { ...snapshot, state: entry.success!.partial ? 'partial' : 'fresh' } : snapshot;
    const outcome = { ...result, date, completedAt };
    for (const listener of this.listeners) listener(outcome);
    return result;
  }

  private recordFailure(date: string, entry: Entry, started: number, interval: number, cause: unknown) {
    const { delay, metrics, respectRetryAfter, backoff } = this.options;
    const error = cause instanceof HttpError ? cause : new HttpError('Failed to check availability.');
    const completed = this.now();
    const count = (entry.failure?.count ?? 0) + 1;
    const base = Math.max(delay, interval);
    let retry = base;
    if (backoff && isBackoffError(error)) {
      const streak = (entry.backoffFailures ?? 0) + 1;
      entry.backoffFailures = streak;
      const maxBackoff = Math.max(base, this.options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS);
      const jitter = this.options.backoffJitter ?? DEFAULT_BACKOFF_JITTER;
      const exp = Math.min(maxBackoff, base * 2 ** Math.min(streak - 1, 20));
      const factor = jitter > 0 ? 1 + (this.random() * 2 - 1) * jitter : 1;
      retry = Math.min(maxBackoff, Math.max(delay, Math.round(exp * factor)));
    }
    if (respectRetryAfter && error.retryAfterMs > 0) {
      retry = Math.max(retry, error.retryAfterMs);
    }

    entry.completedAt = completed;
    entry.gapAt = completed;
    entry.failure = { error, count, retryAt: Math.min(MAX_DATE, completed + retry) };

    if (error.status === 429) {
      this.stats.limited++;
      this.globalGapAt = completed;
      if (respectRetryAfter && error.retryAfterMs > 0) {
        this.browserRateLimit(error.retryAfterMs);
      }
    } else {
      this.stats.errors++;
    }

    metrics?.count('http_requests_total', 1, { status: error.status, kind: error.kind }, new Date(completed));

    const elapsed = formatDuration(Math.max(0, completed - started));
    const nextSec = Math.max(1, Math.ceil((this.nextAt(date, interval) - completed) / 1000));
    const reasonText = this.describeFailure(error);
    this.logMessage('warn', 'http', `${date}: ${reasonText} (${elapsed}) - next attempt in ${nextSec} s.`);
  }

  private describeFailure(error: HttpError): string {
    if (error.status === 429) return 'HTTP 429 (rate limited)';
    if (error.kind === 'timeout') return 'request timeout';
    if (error.kind === 'tls') return `TLS certificate error (${error.message})`;
    if (error.kind === 'server') return `server error (HTTP ${error.status})`;
    if (error.status) return `HTTP ${error.status} error`;
    return error.message;
  }
}
