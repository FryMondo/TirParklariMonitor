import { isReal } from './config.js';

export function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if ((raw !== undefined && !/^\d+$/.test(raw.trim())) || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name}: expected an integer between ${min} and ${max}.`);
  }
  return value;
}

export function pollConfig(env: NodeJS.ProcessEnv = process.env) {
  const defaultDelay = env.REQUEST_DELAY_MS === undefined ? (isReal(env) ? 1000 : 0) : 1000;
  return {
    interval: integer(env, 'POLL_INTERVAL_SECONDS', 60, 1, 86400) * 1000,
    periodInterval: integer(env, 'PERIOD_POLL_INTERVAL_SECONDS', 10, 1, 86400) * 1000,
    timeout: integer(env, 'REQUEST_TIMEOUT_SECONDS', 10, 1, 300) * 1000,
    delay: integer(env, 'REQUEST_DELAY_MS', defaultDelay, 0, 60000),
  };
}
