export function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if ((raw !== undefined && !/^\d+$/.test(raw.trim())) || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name}: очікується ціле число ${min}–${max}.`);
  }
  return value;
}

export function pollConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    interval: integer(env, 'POLL_INTERVAL_SECONDS', 60, 1, 86400) * 1000,
    periodInterval: integer(env, 'PERIOD_POLL_INTERVAL_SECONDS', 10, 1, 86400) * 1000,
    timeout: integer(env, 'REQUEST_TIMEOUT_SECONDS', 10, 1, 300) * 1000,
    // Accept legacy REQUEST_DELAY_MS=0 while retaining the background transport floor.
    delay: Math.max(1000, integer(env, 'REQUEST_DELAY_MS', 1000, 0, 60000)),
  };
}
