import { setTimeout as sleep } from 'node:timers/promises';
import { fetchDate, HttpError, type AvailabilityData } from './http.js';
import { contradictoryTotals, missingCoverage, classify } from './model.js';
import { metric } from './metrics.js';
import { istanbulDate } from './core.js';

export const MIN_RATE_PAUSE = 300_000;
const RECOVERY_SPACING = [120_000, 60_000, 30_000];
const MAX_DATE = 8_640_000_000_000_000;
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
  recordLimit?(at:number):number;
  load(): Pause | undefined;
  save(pause: Pause | undefined): void;
  journal?: {
    load(today: string): { dates: StoredDate[]; lastStart?: number };
    begin(at: number): void;
    finish(entry: StoredDate): void;
    prune(today: string): void;
  };
};
export type Recovery = { phase: 'normal' | 'cooldown' | 'probe' | 'blocked' | 'stopped'; steps: number; total: number; nextAt?: number; reason?: Pause['reason'] };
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
};
type Options = {
  timeout: number;
  delay: number;
  signal: AbortSignal;
  store?: PauseStore;
  log?: (line: string) => void;
  client?: typeof fetchDate;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<unknown>;
};

export class RequestCoordinator {
  private readonly cache = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<Result>>();
  private queue = Promise.resolve();
  private lastStart = -Infinity;
  private pause?: Pause;
  private globalGapAt = -Infinity;
  private storageBlocked = false;
  private storedDay?: string;
  private readonly listeners = new Set<(outcome: Outcome) => void>();
  private readonly now: () => number;
  private readonly wait: NonNullable<Options['wait']>;
  readonly stats = {requests:0, successes:0, limited:0, errors:0, cacheHits:0, deduplicated:0};

  constructor(private readonly options: Options) {
    this.pause = options.store?.load();
    this.globalGapAt = this.pause?.gapAt ?? (this.pause?.last429 || -Infinity);
    this.now = options.now ?? Date.now;
    this.wait = options.wait ?? ((ms,signal) => sleep(ms,undefined,{signal}));
    const journal = options.store?.journal;
    if (journal) {
      this.storedDay = istanbulDate(new Date(this.now()));
      const loaded = journal.load(this.storedDay);
      this.lastStart = loaded.lastStart ?? -Infinity;
      for (const {date,...entry} of loaded.dates) {
        this.cache.set(this.key(date), {...entry, restored: true, gapAt: entry.failure ? entry.completedAt : undefined});
      }
    }
  }

  private key(date: string) { return `hamzabeyli|${date}`; }
  private log(line: string) { this.options.log?.(line); }
  private setPause(pause: Pause | undefined) {
    this.persist('pause', () => this.options.store?.save(pause));
    this.pause = pause;
  }

  private persist(operation: string, write: () => void) {
    try { write(); }
    catch {
      this.storageBlocked = true;
      this.log(`tir critical storage_write_failed operation=${operation}; GET заблоковано`);
      throw new Error('Критична помилка сховища TirParklari. HTTP-запити заблоковано.');
    }
  }

  onOutcome(listener: (outcome: Outcome) => void) {
    this.listeners.add(listener);
  }

  browserRateLimit(retryAfterMs: number) {
    const now = this.now();
    const strikes = (this.pause?.strikes ?? 0) + 1;
    this.globalGapAt = now;
    let count=strikes;
    this.persist('rate_history',()=>{count=this.options.store?.recordLimit?.(now) ?? strikes;});
    const stopped=count>=3 || this.pause?.stopped;
    if(stopped)this.log('tir monitoring_stopped repeated_429 · Після уточнення умов сервісу виконайте npm run monitoring:resume');
    this.setPause({stopped,reason:'rate_limit', last429:now, gapAt:now, strikes, successes:0,
      until:Math.min(MAX_DATE,Math.max(this.pause?.until ?? 0,now + retryAfterMs,now + MIN_RATE_PAUSE * 2 ** Math.min(5,strikes-1)))});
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
    const keys = new Set(dates.map(date => this.key(date)));
    for (const key of this.cache.keys()) if (!keys.has(key) && !this.pending.has(key)) this.cache.delete(key);
  }

  nextAt(date: string, interval: number): number {
    if (this.storageBlocked || this.pause?.stopped) return Infinity;
    return Math.max(this.dateDueAt(date,interval), this.pause?.until ?? 0);
  }

  dateDueAt(date: string, interval: number): number {
    const entry = this.cache.get(this.key(date));
    return entry?.failure?.retryAt ?? (entry?.completedAt === undefined ? 0 : entry.completedAt + interval);
  }

  snapshot(date: string, interval: number): Result {
    const entry = this.cache.get(this.key(date));
    const limited = this.pause?.reason === 'rate_limit' && this.now() < this.pause.until && this.pause.successes === 0;
    const success = entry?.success;
    const current = success && !entry.restored && !entry.failure && this.now() < success.at + interval && success.at > this.globalGapAt;
    const steps = this.pause?.successes ?? 0;
    const phase = this.storageBlocked ? 'blocked' : this.pause?.stopped ? 'stopped' : !this.pause ? 'normal' : limited || (steps === 0 && this.now() < this.pause.until) ? 'cooldown' : 'probe';
    return {
      data: success?.data,
      state: limited ? 'rate_limited' : current ? success.partial ? 'partial' : 'fresh' : success ? 'stale' : 'missing',
      receivedAt: success?.at,
      attemptedAt: entry?.attemptedAt,
      completedAt: entry?.completedAt,
      error: entry?.failure?.error.message,
      kind: entry?.failure?.error.kind ?? (this.pause?.reason==='tls'?'tls':this.pause?.reason==='protection'?'forbidden':undefined),
      httpStatus: entry?.failure ? entry.failure.error.status || undefined : success?.data.httpStatus ?? (success ? 200 : undefined),
      nextAt: this.nextAt(date,interval),
      gapAt: Math.max(entry?.gapAt ?? -Infinity,this.globalGapAt),
      restored: entry?.restored,
      recovery: {phase, steps, total: RECOVERY_SPACING.length + 1, reason: this.pause?.reason,
        nextAt: this.pause && !this.storageBlocked ? Math.max(this.nextAt(date,interval),this.lastStart + this.options.delay) : undefined},
    };
  }

  request(date: string, interval: number, reason: Reason): Promise<Result> {
    const key = this.key(date);
    const existing = this.pending.get(key);
    if (existing) {
      this.stats.deduplicated++;
      this.log(`tir deduplicated date=${date} reason=${reason}`);
      return existing;
    }
    const cached = this.snapshot(date,interval);
    if (this.now() < cached.nextAt!) {
      if (cached.state==='fresh' || cached.state==='partial') {
        this.stats.cacheHits++;
        this.log(`tir cache date=${date} reason=${reason} received_at=${cached.receivedAt}`);
      } else {
        this.log(`tir deferred date=${date} reason=${reason} state=${cached.state} next_at=${cached.nextAt}`);
      }
      return Promise.resolve(cached);
    }
    const queued=performance.now();
    const task = this.queue.then(() => this.execute(date,interval,reason,queued));
    const shared = task.finally(() => this.pending.delete(key));
    this.pending.set(key,shared);
    this.queue = shared.then(()=>{},()=>{});
    return shared;
  }

  private async execute(date: string, interval: number, reason: Reason, queued:number): Promise<Result> {
    const {signal,delay,timeout} = this.options;
    signal.throwIfAborted();
    if (this.now() < this.nextAt(date,interval)) return this.snapshot(date,interval);
    const spacing = this.lastStart + delay - this.now();
    if (spacing > 0) await this.wait(spacing,signal);
    signal.throwIfAborted();
    if (this.now() < this.nextAt(date,interval)) return this.snapshot(date,interval);

    this.pruneStoredDates();
    const key = this.key(date);
    const entry = this.cache.get(key) ?? {};
    const started = this.now();
    this.persist('begin', () => this.options.store?.journal?.begin(started));
    this.lastStart = started;
    entry.attemptedAt = started;
    this.cache.set(key,entry);
    const requestReason = this.pause ? 'probe' : entry.failure ? 'retry' : reason;
    this.stats.requests++;
    this.log(`tir request date=${date} reason=${requestReason} trigger=${reason}`);
    const requestStart=performance.now();
    this.log(metric('request_queue_wait_ms',requestStart-queued));
    let schemaMs=0;
    let data: AvailabilityData | undefined;
    try {
      data = this.options.client && this.options.client!==fetchDate ? await this.options.client(date,timeout,signal) : await fetchDate(date,timeout,signal,fetch,ms=>{schemaMs=ms;});
    } catch (cause) {
      if (signal.aborted) throw cause;
      this.recordFailure(date,entry,started,interval,cause);
    }
    this.log(metric('availability_request_ms',performance.now()-requestStart-schemaMs));
    if (data) {
      const completed = this.now();
      const validationStart=performance.now();
      const contradictory = contradictoryTotals(data);
      const incomplete = contradictory || missingCoverage(data);
      const partial = incomplete || data.dilimler.some(slot => classify(slot)==='UNKNOWN');
      this.log(metric('response_validation_ms',performance.now()-validationStart+schemaMs));
      entry.success = {data,at:completed,partial};
      entry.completedAt = completed;
      entry.failure = undefined;
      entry.restored = false;
      this.stats.successes++;
      this.log(`tir response date=${date} status=${data.httpStatus ?? 200} elapsed_ms=${completed-started} validation=${contradictory?'contradictory':partial?'partial':'ok'}`);
      if (this.pause) {
        const successes = incomplete ? this.pause.successes : this.pause.successes + 1;
        if (successes > RECOVERY_SPACING.length) this.setPause(undefined);
        else this.setPause({...this.pause, successes, until: completed + Math.max(delay, RECOVERY_SPACING[Math.max(0,successes-1)])});
      }
    }
    const completedAt = entry.completedAt!;
    this.persist('finish', () => this.options.store?.journal?.finish({date, attemptedAt: started, completedAt, success: entry.success, failure: entry.failure}));
    const snapshot = this.snapshot(date,interval);
    const result: Result = data ? {...snapshot,state:entry.success!.partial?'partial':'fresh'} : snapshot;
    const outcome = {...result,date,completedAt};
    for (const listener of this.listeners) listener(outcome);
    return result;
  }

  private recordFailure(date: string, entry: Entry, started: number, interval: number, cause: unknown) {
    const {delay} = this.options;
    const error = cause instanceof HttpError ? cause : new HttpError('Не вдалося перевірити доступність.');
    const completed = this.now();
    const count = (entry.failure?.count ?? 0) + 1;
    const backoff = Math.min(300_000, 30_000 * 2 ** Math.min(4,count-1));
    const retry = Math.max(delay,backoff,error.retryAfterMs,error.temporary || error.status===429 ? 0 : interval);
    entry.completedAt = completed;
    entry.gapAt = completed;
    entry.failure = {error,count,retryAt:Math.min(MAX_DATE,completed+retry)};
    if (error.status === 429) {
      this.stats.limited++;
      this.globalGapAt = completed;
      this.browserRateLimit(error.retryAfterMs);
    } else {
      this.stats.errors++;
      const protection = ['unauthorized','forbidden','html','content_type','tls'].includes(error.kind);
      if (protection || this.pause) {
        this.globalGapAt = completed;
        this.setPause({
          reason:this.pause?.reason ?? (error.kind==='tls'?'tls':'protection'),
          last429:this.pause?.last429 ?? 0,
          gapAt:completed,
          strikes:this.pause?.strikes ?? 0,
          successes:0,
          until:Math.min(MAX_DATE,completed+Math.max(MIN_RATE_PAUSE,error.retryAfterMs)),
        });
      }
    }
    this.log(`tir response date=${date} status=${error.status || 'none'} elapsed_ms=${completed-started} error=${error.kind} retry_after_ms=${error.retryAfterMs} next_at=${this.nextAt(date,interval)} pause_until=${this.pause?.until ?? 'none'}`);
  }
}
