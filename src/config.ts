export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type AppConfig = {
  isReal: boolean;
  realBaseUrl: string;
  mockBaseUrl: string;
  mockHost: string;
  mockPort: number;
  targetBaseUrl: string;
  logLevel: LogLevel;
  respectRetryAfter: boolean;
  turnstile: {
    siteKey: string;
    secretKey: string;
  };
  mockDefaultHoldSeconds: number;
  mockDefaultOtp: string;
  mockAdminDisabled: boolean;
  mockDemoLoopSeconds: number;
};

const DEFAULT_REAL_BASE_URL = 'https://tirparklari.com.tr';
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

function parseBoolean(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const normalized = raw.trim();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`${name}: expected true or false`);
}

function parseInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name}: expected an integer between ${min} and ${max}.`);
  }
  return value;
}

function normalizeUrl(name: string, raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${name}: invalid URL "${raw}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${name}: invalid URL "${raw}" (only http or https is allowed).`);
  }
  return trimmed.replace(/\/+$/, '');
}

function parseLogLevel(env: NodeJS.ProcessEnv): LogLevel {
  const raw = env.LOG_LEVEL;
  if (raw === undefined) return 'info';
  const normalized = raw.trim().toLowerCase();
  if ((LOG_LEVELS as readonly string[]).includes(normalized)) {
    return normalized as LogLevel;
  }
  throw new Error('LOG_LEVEL: expected debug, info, warn, or error.');
}

function parseMockHost(env: NodeJS.ProcessEnv): string {
  const raw = env.MOCK_HOST;
  if (raw === undefined) return 'localhost';
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('MOCK_HOST cannot be empty.');
  return trimmed;
}

function parseOtp(env: NodeJS.ProcessEnv): string {
  const raw = env.MOCK_DEFAULT_OTP;
  if (raw === undefined) return '123456';
  const trimmed = raw.trim();
  if (!/^\d{4,8}$/.test(trimmed)) {
    throw new Error('MOCK_DEFAULT_OTP: expected 4-8 digits.');
  }
  return trimmed;
}

export function isReal(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBoolean(env, 'IS_REAL', true);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const real = isReal(env);
  const mockHost = parseMockHost(env);
  const mockPort = parseInteger(env, 'MOCK_PORT', 8787, 1, 65535);
  const realBaseUrl = normalizeUrl('REAL_BASE_URL', env.REAL_BASE_URL ?? DEFAULT_REAL_BASE_URL);
  const mockBaseUrl = normalizeUrl('MOCK_BASE_URL', env.MOCK_BASE_URL ?? `http://${mockHost}:${mockPort}`);
  return {
    isReal: real,
    realBaseUrl,
    mockBaseUrl,
    mockHost,
    mockPort,
    targetBaseUrl: real ? realBaseUrl : mockBaseUrl,
    logLevel: parseLogLevel(env),
    respectRetryAfter: parseBoolean(env, 'RESPECT_RETRY_AFTER', real),
    turnstile: {
      siteKey: (env.TURNSTILE_SITE_KEY ?? '').trim(),
      secretKey: (env.TURNSTILE_SECRET_KEY ?? '').trim(),
    },
    mockDefaultHoldSeconds: parseInteger(env, 'MOCK_DEFAULT_HOLD_SECONDS', 360, 1, 86400),
    mockDefaultOtp: parseOtp(env),
    mockAdminDisabled: parseBoolean(env, 'MOCK_ADMIN_DISABLED', false),
    mockDemoLoopSeconds: parseInteger(env, 'MOCK_DEMO_LOOP_SECONDS', 0, 0, 86400),
  };
}

export function getTargetBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const real = isReal(env);
  if (real) {
    return normalizeUrl('REAL_BASE_URL', env.REAL_BASE_URL ?? DEFAULT_REAL_BASE_URL);
  }
  const mockHost = parseMockHost(env);
  const mockPort = parseInteger(env, 'MOCK_PORT', 8787, 1, 65535);
  return normalizeUrl('MOCK_BASE_URL', env.MOCK_BASE_URL ?? `http://${mockHost}:${mockPort}`);
}

export function availabilityUrl(date: string, env: NodeJS.ProcessEnv = process.env): string {
  return `${getTargetBaseUrl(env)}/api/v1/randevu/musaitlik/hamzabeyli?gun=${date}`;
}

export function bookingPageUrl(env: NodeJS.ProcessEnv = process.env): string {
  return `${getTargetBaseUrl(env)}/randevu/al?park=hamzabeyli&lang=uk`;
}
