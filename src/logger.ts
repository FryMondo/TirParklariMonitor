import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { LogLevel } from './config.js';
import { istanbulDate } from './core.js';

export type LogComponent = 'app' | 'http' | 'monitor' | 'tg_bot' | 'live' | 'browser' | 'turnstile' | 'mock';
export type LogKind = 'monitor' | 'users';

export type LoggerOptions = {
  retentionDays?: number;
  dir?: string;
  level?: LogLevel;
  consoleLevel?: LogLevel;
  echoToConsole?: boolean;
  secrets?: readonly string[];
};

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function istanbulParts(now: Date): Record<string, string> {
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
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  return map;
}

export function formatLogTimestamp(now = new Date()): string {
  const p = istanbulParts(now);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} +03:00`;
}

export function formatIsoIstanbul(now = new Date()): string {
  const p = istanbulParts(now);
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.${ms}+03:00`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '0 ms';
  const clamped = Math.max(0, ms);
  if (clamped < 1000) return `${Math.round(clamped)} ms`;
  if (clamped < 60_000) {
    const secs = Number((clamped / 1000).toFixed(clamped < 10_000 ? 2 : 1));
    return `${secs} s`;
  }
  const totalSec = Math.round(clamped / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s === 0 ? `${m} m` : `${m} m ${s} s`;
}

export function redactSecrets(text: string, extraSecrets?: readonly string[]): string {
  let result = text.replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_TOKEN]');
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (secret && secret.length > 0) {
        result = result.split(secret).join('[REDACTED]');
      }
    }
  }
  return result;
}

const ERROR_CODE_RE = /^[A-Z0-9_]+$/;

function readErrorCode(node: unknown): string | undefined {
  if (typeof node !== 'object' || node === null || !('code' in node)) return undefined;
  const code = (node as { code?: unknown }).code;
  return typeof code === 'string' && ERROR_CODE_RE.test(code) ? code : undefined;
}

/**
 * Walks an error's cause chain and AggregateError.errors to find the first machine error code.
 */
export function extractErrorCode(err: unknown): string | undefined {
  const seen = new Set<unknown>();
  const walk = (node: unknown, depth: number): string | undefined => {
    if (depth > 8 || node === null || typeof node !== 'object' || seen.has(node)) return undefined;
    seen.add(node);
    const direct = readErrorCode(node);
    if (direct) return direct;
    if ('cause' in node) {
      const fromCause = walk((node as { cause?: unknown }).cause, depth + 1);
      if (fromCause) return fromCause;
    }
    if ('errors' in node && Array.isArray((node as { errors?: unknown }).errors)) {
      for (const child of (node as { errors: unknown[] }).errors) {
        const fromChild = walk(child, depth + 1);
        if (fromChild) return fromChild;
      }
    }
    return undefined;
  };
  return walk(err, 0);
}

function collectCauseParts(err: unknown): string[] {
  const parts: string[] = [];
  const seen = new Set<unknown>();

  const formatNode = (node: unknown): string | undefined => {
    if (node === null || node === undefined) return undefined;
    if (typeof node !== 'object') {
      const text = String(node).trim();
      return text || undefined;
    }
    const code = readErrorCode(node);
    const rawMsg =
      node instanceof Error
        ? node.message.trim()
        : 'message' in node && typeof (node as { message?: unknown }).message === 'string'
          ? (node as { message: string }).message.trim()
          : '';
    if (code && rawMsg && rawMsg !== code) {
      return rawMsg.startsWith(`${code}:`) ? rawMsg : `${code}: ${rawMsg}`;
    }
    return code || rawMsg || undefined;
  };

  const walk = (node: unknown, depth: number, includeSelf: boolean): void => {
    if (depth > 8 || node === null || node === undefined) return;
    if (typeof node === 'object') {
      if (seen.has(node)) return;
      seen.add(node);
    }
    if (includeSelf) {
      const formatted = formatNode(node);
      if (formatted && parts.at(-1) !== formatted) {
        parts.push(formatted);
      }
    }
    if (typeof node === 'object') {
      if ('errors' in node && Array.isArray((node as { errors?: unknown }).errors)) {
        for (const child of (node as { errors: unknown[] }).errors) {
          walk(child, depth + 1, true);
        }
      }
      if ('cause' in node && (node as { cause?: unknown }).cause !== undefined) {
        walk((node as { cause?: unknown }).cause, depth + 1, true);
      }
    }
  };

  walk(err, 0, false);
  return parts;
}

/**
 * Formats an error message with its full err.cause / AggregateError chain, redacting secrets.
 */
export function formatErrorDetail(err: unknown, extraSecrets?: readonly string[]): string {
  let base: string;
  if (err instanceof Error) {
    const code = readErrorCode(err);
    const msg = err.message || err.name;
    base = code && !msg.includes(code) ? `${code}: ${msg}` : msg;
  } else {
    base = String(err);
  }
  const causes = collectCauseParts(err);
  const raw = causes.length > 0 ? `${base} (${causes.join('; ')})` : base;
  return redactSecrets(raw, extraSecrets);
}

export function formatError(err: unknown, extraSecrets?: readonly string[]): string {
  const base = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const causes = collectCauseParts(err);
  const raw = causes.length > 0 ? `${base} (${causes.join('; ')})` : base;
  return redactSecrets(raw, extraSecrets);
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 4) return '***';
  return `***${digits.slice(-4)}`;
}

export class Logger {
  private readonly retentionDays: number;
  private readonly dir: string;
  private readonly level: LogLevel;
  private readonly consoleLevel: LogLevel;
  private readonly echoToConsole: boolean;
  private readonly secrets: readonly string[];

  constructor(options?: LoggerOptions);
  constructor(retentionDays: number, dir?: string, level?: LogLevel);
  constructor(
    optionsOrRetention: LoggerOptions | number = {},
    legacyDir?: string,
    legacyLevel?: LogLevel,
  ) {
    if (typeof optionsOrRetention === 'number') {
      this.retentionDays = optionsOrRetention;
      this.dir = legacyDir ?? 'logs';
      this.level = legacyLevel ?? 'info';
      this.consoleLevel = this.level;
      this.echoToConsole = false;
      this.secrets = this.defaultEnvSecrets();
    } else {
      this.retentionDays = optionsOrRetention.retentionDays ?? 30;
      this.dir = optionsOrRetention.dir ?? 'logs';
      this.level = optionsOrRetention.level ?? 'info';
      this.consoleLevel = optionsOrRetention.consoleLevel ?? this.level;
      this.echoToConsole = optionsOrRetention.echoToConsole ?? false;
      this.secrets = [
        ...this.defaultEnvSecrets(),
        ...(optionsOrRetention.secrets ?? []).filter(Boolean),
      ];
    }
    mkdirSync(this.dir, { recursive: true });
  }

  private defaultEnvSecrets(): string[] {
    const candidates = [process.env.TELEGRAM_BOT_TOKEN, process.env.TURNSTILE_SECRET_KEY];
    return candidates.map((s) => s?.trim() ?? '').filter((s) => s.length > 0);
  }

  log(level: LogLevel, component: LogComponent, message: string, now = new Date(), kind: LogKind = 'monitor'): void {
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[this.level]) return;
    const path = join(this.dir, `${kind}.log`);
    const day = istanbulDate(now);
    if (existsSync(path)) {
      const modified = statSync(path).mtime;
      const oldDay = istanbulDate(modified);
      if (oldDay < day) {
        let suffix = 0;
        let rotated = join(this.dir, `${kind}.${oldDay}.log`);
        while (existsSync(rotated)) {
          rotated = join(this.dir, `${kind}.${oldDay}.${++suffix}.log`);
        }
        renameSync(path, rotated);
      }
    }
    const clean = redactSecrets(message, this.secrets);
    const line = `[${formatLogTimestamp(now)}] [${level.toUpperCase()}] [${component}] ${clean}`;
    appendFileSync(path, `${line}\n`, 'utf8');
    if (this.echoToConsole && kind === 'monitor' && LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[this.consoleLevel]) {
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    }
  }

  debug(component: LogComponent, message: string, now?: Date): void {
    this.log('debug', component, message, now, 'monitor');
  }

  info(component: LogComponent, message: string, now?: Date): void {
    this.log('info', component, message, now, 'monitor');
  }

  warn(component: LogComponent, message: string, now?: Date): void {
    this.log('warn', component, message, now, 'monitor');
  }

  error(component: LogComponent, message: string, now?: Date): void {
    this.log('error', component, message, now, 'monitor');
  }

  user(message: string, level: LogLevel = 'info', now?: Date): void {
    this.log(level, 'tg_bot', message, now, 'users');
  }

  write(kind: LogKind, message: string, now = new Date()): void {
    this.log('info', kind === 'users' ? 'tg_bot' : 'monitor', message, now, kind);
  }

  cleanup(now = new Date()): void {
    const cutoff = now.valueOf() - this.retentionDays * 86_400_000;
    for (const name of readdirSync(this.dir)) {
      const isRotatedLog = /^(monitor|users)\.\d{4}-\d{2}-\d{2}(?:\.\d+)?\.log$/.test(name);
      const isRotatedMetrics = /^metrics\.\d{4}-\d{2}-\d{2}(?:\.\d+)?\.jsonl$/.test(name);
      if (!isRotatedLog && !isRotatedMetrics) continue;
      const path = join(this.dir, name);
      if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
    }
  }
}
