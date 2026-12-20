import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseEnv } from 'dotenv';
import { Bot } from 'grammy';
import { Repository } from './database.js';
import { formatDuration, formatError, Logger } from '../src/logger.js';
import { MetricsRecorder } from '../src/metrics.js';
import { SharedMonitor, pollTickMs, trackingLabel } from './monitor.js';
import { Notifications } from './notifications.js';
import { makeBot } from './bot.js';
import { pollConfig } from '../src/poll-config.js';
import { loadConfig } from '../src/config.js';
import { RequestCoordinator } from '../src/request-coordinator.js';
import { openRequestState, RequestStateError } from '../src/request-state.js';

class ConfigError extends Error {}
function missingTokenMessage():string {
  const path=resolve('.env');
  if(!existsSync(path)) return `File ${path} not found. Create it from .env.example and add TELEGRAM_BOT_TOKEN=your_token.`;
  let contents:Buffer;
  try {contents=readFileSync(path);} catch {return `Failed to read ${path}. Check file permissions.`;}
  if(contents.includes(0)) return `File ${path} has an unsupported encoding. Save it as UTF-8.`;
  const value=parseEnv(contents).TELEGRAM_BOT_TOKEN;
  if(value?.trim()) return 'TELEGRAM_BOT_TOKEN is set in .env, but is overridden by an empty environment variable. Open a new terminal or unset the empty environment variable.';
  return `No non-empty TELEGRAM_BOT_TOKEN found in ${path}. Add TELEGRAM_BOT_TOKEN=your_token.`;
}
function numeric(name:string,defaultValue:number,min:number,max:number):number {
  const raw=process.env[name], value=raw===undefined?defaultValue:Number(raw);
  if(raw===''||!Number.isInteger(value)||value<min||value>max) throw new ConfigError(`${name}: expected an integer between ${min} and ${max}`);
  return value;
}
function bool(name:string,defaultValue:boolean):boolean {
  const value=process.env[name];if(value===undefined)return defaultValue;
  if(!['true','false','1','0'].includes(value))throw new ConfigError(`${name}: expected true or false`);
  return value==='true'||value==='1';
}
async function main():Promise<void> {
  if(!bool('TELEGRAM_ENABLED',true))throw new ConfigError('Telegram is disabled (TELEGRAM_ENABLED=false).');
  const token=process.env.TELEGRAM_BOT_TOKEN?.trim();if(!token)throw new ConfigError(missingTokenMessage());
  if((process.env.PARK??'hamzabeyli')!=='hamzabeyli')throw new ConfigError('PARK only supports hamzabeyli.');
  let config: ReturnType<typeof pollConfig>;
  let appConfig: ReturnType<typeof loadConfig>;
  try { config=pollConfig(); appConfig=loadConfig(); } catch(e) { throw new ConfigError((e as Error).message); }
  const retention=numeric('LOG_RETENTION_DAYS',30,1,3650),defaultUrgent=bool('DEFAULT_URGENT_NOTIFICATIONS',false);
  const dbPath=process.env.DATABASE_PATH??'./data/monitor.db';if(!dbPath.trim())throw new ConfigError('DATABASE_PATH cannot be empty.');
  const logger = new Logger({ retentionDays: retention, level: appConfig.logLevel });
  const metrics = new MetricsRecorder({ mode: appConfig.isReal ? 'real' : 'mock' });
  const controller = new AbortController();
  const bot = new Bot(token);
  const requestState = openRequestState();
  let repo: Repository | undefined;
  try {
    const coordinator = new RequestCoordinator({
      ...config,
      signal: controller.signal,
      store: requestState,
      respectRetryAfter: appConfig.respectRetryAfter,
      backoff: appConfig.isReal,
      logger,
      metrics,
    });
    const repository = repo = new Repository(dbPath);
    repository.invalidateAfterRestart();
    const notifications = new Notifications(repository, bot.api, logger, Date.now, metrics);
    const monitor = new SharedMonitor(repository, logger, { ...config, respectRetryAfter: appConfig.respectRetryAfter, backoff: appConfig.isReal }, controller.signal, undefined, undefined, async t => {
      notifications.enqueueExpired(t.user_id, `⏱ ${trackingLabel(t)} завершено: вибраний період минув.`);
      run(() => notifications.flush());
    }, coordinator, () => run(() => notifications.flush()), metrics);
    const tasks = new Set<Promise<unknown>>();
    const run = (fn: () => Promise<unknown>) => {
      if (controller.signal.aborted) return;
      const task = fn().catch((err) => {
        if (!controller.signal.aborted) logger.error('tg_bot', `Background task error: ${formatError(err)}.`);
      }).finally(() => tasks.delete(task));
      tasks.add(task);
    };
    makeBot(bot, repository, logger, monitor, notifications, defaultUrgent, undefined, run, { isReal: appConfig.isReal });
    logger.cleanup();
    logger.info(
      'tg_bot',
      `Telegram bot starting (mode: ${appConfig.isReal ? 'real' : 'mock'}, interval: ${formatDuration(config.interval)}, period: ${formatDuration(config.periodInterval)}, delay: ${config.delay} ms, target: ${appConfig.targetBaseUrl}).`,
    );

    let pollBusy = false;
    let sweepBusy = false;
    let started = false;
    const poll = () => {
      if (!started || pollBusy || controller.signal.aborted) return;
      pollBusy = true;
      run(async()=>{
        try {
          await monitor.cycle();
          run(()=>notifications.flush());
        } finally { pollBusy = false; }
      });
    };
    const sweep = () => {
      if (!started || sweepBusy || controller.signal.aborted) return;
      sweepBusy = true;
      run(async()=>{
        try {
          await monitor.sweepExpired();
          await notifications.flush();
        } finally { sweepBusy = false; }
      });
    };
    const timers = [
      setInterval(poll,pollTickMs(config)),
      setInterval(sweep,5000),
      setInterval(()=>run(async()=>logger.cleanup()),86400000),
    ];
    const stop = () => {
      controller.abort();
      for (const timer of timers) clearInterval(timer);
      void bot.stop().catch((err) => logger.error('tg_bot', `Error stopping Telegram polling: ${formatError(err)}.`));
    };
    process.once('SIGINT',stop);
    process.once('SIGTERM',stop);
    try {
      await bot.start({onStart:()=>{
        started = true;
        console.log('Telegram bot started. Press Ctrl+C to stop.');
        poll();
      }});
    } finally {
      controller.abort();
      for (const timer of timers) clearInterval(timer);
      await Promise.allSettled([...tasks]);
      process.removeListener('SIGINT',stop);
      process.removeListener('SIGTERM',stop);
      logger.info('tg_bot', 'Telegram bot stopped.');
    }
  } finally {
    try { repo?.close(); } finally { requestState.close(); }
  }
}
main().catch(e=>{console.error(e instanceof ConfigError || e instanceof RequestStateError ? e.message:'Failed to start Telegram bot. Check configuration, token, and connection.');process.exitCode=1;});
