import { formatIsoIstanbul, type Logger } from '../src/logger.js';

export type TurnstileMode = 'off' | 'test_pass' | 'test_block' | 'test_interactive' | 'custom';

const TURNSTILE_MODES: readonly TurnstileMode[] = [
  'off',
  'test_pass',
  'test_block',
  'test_interactive',
  'custom',
];

export function isValidTurnstileMode(value: unknown): value is TurnstileMode {
  return typeof value === 'string' && (TURNSTILE_MODES as readonly string[]).includes(value);
}

export const TURNSTILE_TEST_KEYS = {
  test_pass: {
    siteKey: '1x00000000000000000000AA',
    secretKey: '1x0000000000000000000000000000000AA',
  },
  test_block: {
    siteKey: '2x00000000000000000000AB',
    secretKey: '2x0000000000000000000000000000000AA',
  },
  test_interactive: {
    siteKey: '3x00000000000000000000FF',
    secretKey: '1x0000000000000000000000000000000AA',
  },
} as const;

export type TurnstileVerifyRecord = {
  mode: TurnstileMode;
  success: boolean;
  errorCodes: string[];
  action?: string;
  hostname?: string;
  challengeTs?: string;
  durationMs: number;
  checkedAt: string;
  skippedNetwork: boolean;
};

export type TurnstileClientConfig = {
  mode: TurnstileMode;
  siteKey: string;
  customKeysConfigured: boolean;
  expectedAction: string;
};

export type TurnstileServiceOptions = {
  initialMode?: TurnstileMode;
  customSiteKey?: string;
  customSecretKey?: string;
  verifyUrl?: string;
  expectedAction?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
  logger?: Logger;
};

const DEFAULT_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export class TurnstileService {
  private mode: TurnstileMode;
  private readonly customSiteKey: string;
  private readonly customSecretKey: string;
  private readonly verifyUrl: string;
  private readonly expectedAction: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly logger?: Logger;
  private lastVerify: TurnstileVerifyRecord | null = null;

  constructor(opts: TurnstileServiceOptions = {}) {
    this.mode = opts.initialMode ?? 'off';
    this.customSiteKey = (opts.customSiteKey ?? '').trim();
    this.customSecretKey = (opts.customSecretKey ?? '').trim();
    this.verifyUrl = opts.verifyUrl ?? DEFAULT_VERIFY_URL;
    this.expectedAction = opts.expectedAction ?? 'baslat';
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.now = opts.now ?? (() => new Date());
    this.logger = opts.logger;
  }

  getMode(): TurnstileMode {
    return this.mode;
  }

  setMode(mode: TurnstileMode): void {
    if (!isValidTurnstileMode(mode)) {
      throw new Error(`Некоректний режим Turnstile: ${String(mode)}`);
    }
    this.mode = mode;
  }

  getClientConfig(): TurnstileClientConfig {
    let siteKey = '';
    if (this.mode === 'test_pass' || this.mode === 'test_block' || this.mode === 'test_interactive') {
      siteKey = TURNSTILE_TEST_KEYS[this.mode].siteKey;
    } else if (this.mode === 'custom') {
      siteKey = this.customSiteKey;
    }

    return {
      mode: this.mode,
      siteKey,
      customKeysConfigured: Boolean(this.customSiteKey && this.customSecretKey),
      expectedAction: this.expectedAction,
    };
  }

  getLastVerify(): TurnstileVerifyRecord | null {
    return this.lastVerify ? { ...this.lastVerify, errorCodes: [...this.lastVerify.errorCodes] } : null;
  }

  private resolveSecret(): string {
    if (this.mode === 'test_pass' || this.mode === 'test_block' || this.mode === 'test_interactive') {
      return TURNSTILE_TEST_KEYS[this.mode].secretKey;
    }
    if (this.mode === 'custom') {
      return this.customSecretKey;
    }
    return '';
  }

  private recordAndLog(record: TurnstileVerifyRecord): TurnstileVerifyRecord {
    this.lastVerify = record;
    const codes = record.errorCodes.length ? record.errorCodes.join(',') : 'none';
    if (record.success) {
      this.logger?.info(
        'turnstile',
        `siteverify OK (mode=${record.mode}, action=${record.action ?? '-'}, ${record.durationMs} мс)`,
      );
    } else {
      this.logger?.warn(
        'turnstile',
        `siteverify FAIL (mode=${record.mode}, codes=${codes}, ${record.durationMs} мс)`,
      );
    }
    return { ...record, errorCodes: [...record.errorCodes] };
  }

  async verify(rawToken: string, remoteIp?: string): Promise<TurnstileVerifyRecord> {
    const startMs = performance.now();
    const token = rawToken.trim();
    const checkedAt = formatIsoIstanbul(this.now());

    if (!token) {
      return this.recordAndLog({
        mode: this.mode,
        success: false,
        errorCodes: ['missing-input-response'],
        durationMs: Math.round(performance.now() - startMs),
        checkedAt,
        skippedNetwork: true,
      });
    }

    if (this.mode === 'off') {
      return this.recordAndLog({
        mode: this.mode,
        success: true,
        errorCodes: [],
        action: this.expectedAction,
        hostname: 'localhost',
        durationMs: Math.round(performance.now() - startMs),
        checkedAt,
        skippedNetwork: true,
      });
    }

    const secret = this.resolveSecret();
    if (this.mode === 'custom' && (!this.customSiteKey || !secret)) {
      return this.recordAndLog({
        mode: this.mode,
        success: false,
        errorCodes: ['missing-custom-keys'],
        durationMs: Math.round(performance.now() - startMs),
        checkedAt,
        skippedNetwork: true,
      });
    }

    const params = new URLSearchParams({
      secret,
      response: token,
    });
    if (remoteIp) {
      params.set('remoteip', remoteIp);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.verifyUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: params.toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return this.recordAndLog({
        mode: this.mode,
        success: false,
        errorCodes: ['siteverify-network-error'],
        durationMs: Math.round(performance.now() - startMs),
        checkedAt,
        skippedNetwork: false,
      });
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return this.recordAndLog({
        mode: this.mode,
        success: false,
        errorCodes: [`siteverify-http-${response.status}`],
        durationMs: Math.round(performance.now() - startMs),
        checkedAt,
        skippedNetwork: false,
      });
    }

    let parsed: {
      success?: unknown;
      'error-codes'?: unknown;
      action?: unknown;
      hostname?: unknown;
      challenge_ts?: unknown;
    };
    try {
      parsed = (await response.json()) as typeof parsed;
    } catch {
      return this.recordAndLog({
        mode: this.mode,
        success: false,
        errorCodes: ['siteverify-network-error'],
        durationMs: Math.round(performance.now() - startMs),
        checkedAt,
        skippedNetwork: false,
      });
    }

    let success = parsed.success === true;
    const errorCodes = Array.isArray(parsed['error-codes'])
      ? parsed['error-codes'].filter((c): c is string => typeof c === 'string')
      : [];
    const action = typeof parsed.action === 'string' ? parsed.action : undefined;
    const hostname = typeof parsed.hostname === 'string' ? parsed.hostname : undefined;
    const challengeTs = typeof parsed.challenge_ts === 'string' ? parsed.challenge_ts : undefined;

    if (success && this.expectedAction) {
      if (typeof action === 'string' && action.length > 0 && action !== this.expectedAction) {
        success = false;
        errorCodes.push('action-mismatch');
      } else if (this.mode === 'custom' && action !== this.expectedAction) {
        success = false;
        errorCodes.push('action-mismatch');
      }
    }

    return this.recordAndLog({
      mode: this.mode,
      success,
      errorCodes,
      action,
      hostname,
      challengeTs,
      durationMs: Math.round(performance.now() - startMs),
      checkedAt,
      skippedNetwork: false,
    });
  }
}
