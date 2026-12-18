import { formatErrorDetail, formatIsoIstanbul, type Logger } from '../src/logger.js';
import { parseResponse } from '../src/model.js';
import { integer } from '../src/poll-config.js';
import type { AvailabilityResponse } from './state.js';

export type ProxyStatus = {
  intervalSec: number;
  realBaseUrl: string;
  lastFetchAt: string | null;
  lastFetchDate: string | null;
  lastStatus: number | null;
  lastOk: boolean | null;
  lastError: string | null;
  cachedDates: string[];
};

export type RealDataProxyOptions = {
  realBaseUrl?: string;
  intervalSec?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  logger?: Logger;
};

const DEFAULT_REAL_BASE_URL = 'https://tirparklari.com.tr';
const MIN_INTERVAL_SEC = 10;
const MAX_INTERVAL_SEC = 300;

function cloneAvailability(data: AvailabilityResponse): AvailabilityResponse {
  return {
    ...data,
    dilimler: data.dilimler.map((slot) => ({ ...slot })),
  };
}

export class RealDataProxy {
  private readonly realBaseUrl: string;
  private intervalSec: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly logger?: Logger;

  private readonly cache = new Map<string, { data: AvailabilityResponse; fetchedAtMs: number }>();
  private readonly inflight = new Map<string, Promise<AvailabilityResponse>>();

  private lastFetchAt: string | null = null;
  private lastFetchDate: string | null = null;
  private lastStatus: number | null = null;
  private lastOk: boolean | null = null;
  private lastError: string | null = null;

  constructor(opts: RealDataProxyOptions = {}) {
    this.realBaseUrl = (opts.realBaseUrl ?? DEFAULT_REAL_BASE_URL).trim().replace(/\/+$/, '');
    this.intervalSec = opts.intervalSec ?? 10;
    if (!Number.isInteger(this.intervalSec) || this.intervalSec < MIN_INTERVAL_SEC || this.intervalSec > MAX_INTERVAL_SEC) {
      throw new Error(`proxyIntervalSec: expected an integer between ${MIN_INTERVAL_SEC} and ${MAX_INTERVAL_SEC}.`);
    }
    this.timeoutMs = opts.timeoutMs ?? integer(process.env, 'REQUEST_TIMEOUT_SECONDS', 10, 1, 300) * 1000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? (() => new Date());
    this.logger = opts.logger;
  }

  getIntervalSec(): number {
    return this.intervalSec;
  }

  setIntervalSec(sec: number): void {
    if (!Number.isInteger(sec) || sec < MIN_INTERVAL_SEC || sec > MAX_INTERVAL_SEC) {
      throw new Error(`proxyIntervalSec: expected an integer between ${MIN_INTERVAL_SEC} and ${MAX_INTERVAL_SEC}.`);
    }
    this.intervalSec = sec;
  }

  clearCache(): void {
    this.cache.clear();
  }

  getStatus(): ProxyStatus {
    return {
      intervalSec: this.intervalSec,
      realBaseUrl: this.realBaseUrl,
      lastFetchAt: this.lastFetchAt,
      lastFetchDate: this.lastFetchDate,
      lastStatus: this.lastStatus,
      lastOk: this.lastOk,
      lastError: this.lastError,
      cachedDates: [...this.cache.keys()].sort(),
    };
  }

  async getAvailability(date: string, opts: { force?: boolean } = {}): Promise<AvailabilityResponse> {
    const nowMs = this.now().valueOf();
    const ttlMs = this.intervalSec * 1000;
    const cached = this.cache.get(date);
    if (!opts.force && cached && nowMs - cached.fetchedAtMs < ttlMs) {
      return cloneAvailability(cached.data);
    }

    const existing = this.inflight.get(date);
    if (existing) {
      const data = await existing;
      return cloneAvailability(data);
    }

    const requestPromise = this.fetchFromUpstream(date);
    this.inflight.set(date, requestPromise);
    try {
      const data = await requestPromise;
      return cloneAvailability(data);
    } finally {
      this.inflight.delete(date);
    }
  }

  private async fetchFromUpstream(date: string): Promise<AvailabilityResponse> {
    const url = `${this.realBaseUrl}/api/v1/randevu/musaitlik/hamzabeyli?gun=${encodeURIComponent(date)}`;
    const nowDate = this.now();
    this.lastFetchAt = formatIsoIstanbul(nowDate);
    this.lastFetchDate = date;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const detail = formatErrorDetail(err);
      const msg = isTimeout ? `Request timeout after ${Math.round(this.timeoutMs / 1000)}s (${detail})` : detail;
      this.lastStatus = 0;
      this.lastOk = false;
      this.lastError = msg;
      this.logger?.warn('mock', `[proxy] Real site request failed (${date}): ${msg}`);
      throw new Error(msg, { cause: err });
    }

    this.lastStatus = response.status;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const msg = `HTTP ${response.status}`;
      this.lastOk = false;
      this.lastError = msg;
      this.logger?.warn('mock', `[proxy] Real site (${date}) returned ${msg}`);
      throw new Error(msg);
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('application/json')) {
      await response.body?.cancel().catch(() => {});
      const msg = `Expected JSON, got ${contentType || 'unknown Content-Type'}`;
      this.lastOk = false;
      this.lastError = msg;
      this.logger?.warn('mock', `[proxy] Real site (${date}): ${msg}`);
      throw new Error(msg);
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid JSON';
      this.lastOk = false;
      this.lastError = msg;
      this.logger?.warn('mock', `[proxy] Real site (${date}) returned invalid JSON: ${msg}`);
      throw new Error(msg);
    }

    let parsed: ReturnType<typeof parseResponse>;
    try {
      parsed = parseResponse(raw, date);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Schema validation failed';
      this.lastOk = false;
      this.lastError = msg;
      this.logger?.warn('mock', `[proxy] Real site (${date}) failed schema validation: ${msg}`);
      throw new Error(msg);
    }

    const normalized: AvailabilityResponse = {
      gun: parsed.gun,
      dilimDakika: 30,
      gunKapasite: parsed.gunKapasite,
      gunKalan: parsed.gunKalan,
      gunAlinabilir: parsed.gunAlinabilir,
      gunKapali: typeof raw === 'object' && raw !== null && 'gunKapali' in raw ? Boolean((raw as Record<string, unknown>).gunKapali) : false,
      sunucuZamani: parsed.sunucuZamani,
      dilimler: parsed.dilimler.map((s) => ({ ...s })),
    };

    this.cache.set(date, {
      data: normalized,
      fetchedAtMs: this.now().valueOf(),
    });
    this.lastOk = true;
    this.lastError = null;
    this.logger?.info('mock', `[proxy] Refreshed real data ${date}: free=${normalized.gunAlinabilir}`);
    return normalized;
  }

  async fetchSnapshot(dates: string[]): Promise<{
    days: Map<string, AvailabilityResponse>;
    errors: Record<string, string>;
  }> {
    const days = new Map<string, AvailabilityResponse>();
    const errors: Record<string, string> = {};

    for (const date of dates) {
      try {
        const data = await this.getAvailability(date, { force: true });
        days.set(date, data);
      } catch (err) {
        errors[date] = formatErrorDetail(err);
      }
    }

    return { days, errors };
  }
}
