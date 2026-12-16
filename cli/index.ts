import 'dotenv/config';
import {localSignal} from '../src/metrics.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { appendFileSync } from 'node:fs';
import { fallbackDates, istanbulDate, update } from '../src/core.js';
import { RequestCoordinator } from '../src/request-coordinator.js';
import { openRequestState } from '../src/request-state.js';
import { pollConfig } from '../src/poll-config.js';
import { loadConfig } from '../src/config.js';
import { contradictoryTotals, missingCoverage } from '../src/model.js';
import { append, loadState, saveState } from '../src/storage.js';
import { clockMinutes, compare, dateLabel, inScope, markMissing, observations, parseDateInput, parsePeriod, periodExpired, render, type Period, type Snapshot } from '../src/view.js';

function number(name:string, fallback:number, min:number, max:number):number {
  const raw=process.env[name], n=raw===undefined?fallback:Number(raw);
  if(!Number.isInteger(n)||n<min||n>max||raw==='') throw new Error(`${name}: очікується ціле число від ${min} до ${max}`);
  return n;
}
async function wait(ms:number, signal:AbortSignal):Promise<void> {
  // Node timers overflow above 2^31-1 ms; honor even very long Retry-After values.
  while(ms>0) { const part=Math.min(ms,2_147_483_647); await sleep(part,undefined,{signal}); ms-=part; }
}
function config() {
  const park=process.env.PARK??'hamzabeyli'; if(park!=='hamzabeyli') throw new Error('PARK підтримує лише hamzabeyli');
  const verbose=process.env.VERBOSE??'false'; if(!['true','false','1','0'].includes(verbose)) throw new Error('VERBOSE: true, false, 1 або 0');
  const appConfig=loadConfig();
  return {park,verbose:verbose==='true'||verbose==='1',days:number('FALLBACK_DAYS',4,1,366),...pollConfig(),appConfig};
}
function timestamp(now=new Date()):string {
  const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Istanbul',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(now);
  const p=(name:string)=>parts.find(x=>x.type===name)!.value;
  return `${p('year')}-${p('month')}-${p('day')}T${p('hour')}:${p('minute')}:${p('second')}+03:00`;
}
async function selectPeriod(days:number, signal:AbortSignal):Promise<Period> {
  const rl=createInterface({input:stdin,output:stdout});
  try {
    let date='';
    while(!signal.aborted) {
      try {
        date=parseDateInput(await rl.question('Введіть дату (DD.MM.YYYY): ',{signal}));
        const dates=fallbackDates(days,[]);
        if(!dates.includes(date)) { console.log(`Дата поза доступним діапазоном: ${dateLabel(dates[0])}–${dateLabel(dates.at(-1)!)}.`); continue; }
        break;
      } catch(e) { if(signal.aborted) throw e; console.log(String(e instanceof Error?e.message:e)); }
    }
    while(!signal.aborted) {
      try {
        const period=parsePeriod(date,await rl.question('Введіть період (HH:mm-HH:mm): ',{signal}));
        if(periodExpired(period,days,new Date())) { console.log('Дата або вибраний період уже неактуальні.'); continue; }
        return period;
      } catch(e) { if(signal.aborted) throw e; console.log(String(e instanceof Error?e.message:e)); }
    }
    throw new Error('Моніторинг зупинено.');
  } finally { rl.close(); }
}
async function main() {
  const once=process.argv.includes('--once');
  const {periodInterval,appConfig,...base}=config(), controller=new AbortController();
  const c={...base,interval:process.argv.includes('--period')?periodInterval:base.interval};
  const stop=()=>{ console.log('\nМоніторинг зупинено.'); controller.abort(); };
  process.once('SIGINT',stop); process.once('SIGTERM',stop);
  let period:Period|undefined;
  try { if(process.argv.includes('--period')) period=await selectPeriod(c.days,controller.signal); }
  catch(e) { if(controller.signal.aborted) return; throw e; }
  const state=await loadState();
  async function log(message:string) { const line=`[${timestamp()}] ${message}`; await append('logs/monitor.log',line); if(c.verbose) console.log(line); }
  let failures=0, previous:Snapshot|undefined;
  const requestState=openRequestState();
  console.log('Перевіряємо доступність Hamzabeyli...');
  try {
    await log(`Монітор запущено. interval_ms=${c.interval} request_delay_ms=${c.delay} mode=${appConfig.isReal?'real':'mock'} target=${appConfig.targetBaseUrl}`);
    if(process.env.FALLBACK_DATES) await log('FALLBACK_DATES більше не використовується: дати обчислюються від поточної дати Туреччини.');
    const requests=new RequestCoordinator({...c,signal:controller.signal,store:requestState,log:message=>{
      const line=`[${timestamp()}] ${message}`;
      appendFileSync('logs/monitor.log',line+'\n','utf8');
      if(c.verbose) console.log(line);
    }});
    do {
      if(period && periodExpired(period,c.days,new Date())) { console.log('Обрана дата або період уже минули. Моніторинг завершено.'); break; }
      const dates=period?[period.date]:fallbackDates(c.days,[]), snapshot:Snapshot={dates,observations:[],incomplete:false,failed:[]};
      let retryDelay=0, halted=false, stoppedByProtection=false;
      await log(`Початок перевірки: ${dates.join(', ')}.`);
      for(let i=0;i<dates.length && !controller.signal.aborted;i++) {
        if(period && periodExpired(period,c.days,new Date())) break;
        const date=dates[i];
        const result=await requests.request(date,c.interval,once?'once':'console');
        if(result.recovery?.phase==='stopped')throw new Error('Моніторинг зупинено після повторних HTTP 429. Після уточнення умов сервісу виконайте npm run monitoring:resume.');
        const data=result.state==='fresh' || result.state==='partial' ? result.data : undefined;
        if(!data) {
          snapshot.incomplete=true;
          snapshot.failed.push(date);
          if(result.state==='rate_limited') {
            halted=true;
            retryDelay=Math.max(0,result.nextAt!-Date.now());
            if (!previous?.failed.length) console.log(`Сервіс обмежив запити. Наступна спроба не раніше ${new Date(result.nextAt!).toISOString()}.`);
            await log(`Обмеження запитів: наступна спроба не раніше ${new Date(result.nextAt!).toISOString()}.`);
          }
          if(result.kind==='tls') {
            stoppedByProtection=true;
            console.error(`Не вдалося перевірити TLS-сертифікат. ${result.error??''}`);
          }
          if(result.kind==='unauthorized'||result.kind==='forbidden'||result.kind==='html'||result.kind==='content_type') {
            stoppedByProtection=true;
            await log('Захисна перешкода. Моніторинг зупинено.');
          }
          if(halted||stoppedByProtection) {snapshot.failed.push(...dates.slice(i+1));break;}
        }
        if(data) {
          const checkedAt=new Date(), contradictory=contradictoryTotals(data);
          const current=observations(date,contradictory?[]:data.dilimler,checkedAt,period);
          const floor=date===istanbulDate(checkedAt)?clockMinutes(checkedAt):-1;
          const partial=contradictory||missingCoverage(data,(start,end)=>start>floor&&(!period||(start<period.end&&end>period.start)));
          const daySnapshot:Snapshot={dates:[date],observations:[...current],failed:partial?[date]:[],incomplete:partial||current.some(o=>o.count===null)};
          for(const old of markMissing(previous,daySnapshot,checkedAt,period)) await log(`${old.date} ${old.slot.baslangic}–${old.slot.bitis}: інтервал відсутній у відповіді; стан невідомий.`);
          snapshot.observations.push(...daySnapshot.observations);
          if(daySnapshot.incomplete) snapshot.incomplete=true;
          if(partial) snapshot.failed.push(date);
          const messages:string[]=[];
          // Unknown slots are passed for diagnostics; only in-scope slots update persistent history.
          const hadBaseline = Object.keys(state.slots).some(key => key.startsWith(`${c.park}|${date}|`));
          const events=daySnapshot.incomplete?[]:update(state,c.park,date,current.map(o=>o.slot),m=>messages.push(m));
          for(const message of messages) await log(message);
          await saveState(state);
          for(const event of events) {
            if (!previous && hadBaseline) continue;
            if(event.type==='AVAILABLE_NEW'||event.type==='AVAILABLE_RETURNED') {
              const wasObserved=previous?.observations.some(o=>o.date===date && o.slot.baslangic===event.slot.baslangic && o.slot.bitis===event.slot.bitis && o.count!==null);
              const uncertain=previous && previous.dates.includes(date) && (!wasObserved || previous.failed.includes(date) || previous.observations.some(o=>o.date===date && o.count===null) || daySnapshot.incomplete);
              if(uncertain) { await log(`${date} ${event.slot.baslangic}: зміна після неповних даних не підтверджена.`); continue; }
              localSignal(s=>appendFileSync('logs/monitor.log',`[${timestamp()}] ${s}\n`,'utf8'));
              const s=event.slot, line=`${timestamp()} | Hamzabeyli | ${date} | ${s.baslangic}–${s.bitis} | available=${s.kalan} | ${event.type}`;
              await append('data/available_slots.txt',line); await log(line);
            } else if(event.type==='AVAILABLE_GONE') {
              const comparable=!previous || (previous.observations.some(o=>o.date===date && o.slot.baslangic===event.slot.baslangic && o.slot.bitis===event.slot.bitis && o.count!==null) && !previous.observations.some(o=>o.date===date && o.count===null) && !daySnapshot.incomplete);
              if(comparable) await log(`${date} ${event.slot.baslangic}–${event.slot.bitis}: AVAILABLE_GONE`);
            }
          }
        }
      }
      if(controller.signal.aborted) break;
      if(period && periodExpired(period,c.days,new Date())) { console.log('Обрана дата або період уже минули. Моніторинг завершено.'); break; }
      const finishedAt=new Date();
      if(!period && dates.join(',')!==fallbackDates(c.days,[],finishedAt).join(',')) {
        await log('Дата в Туреччині змінилася під час перевірки; починаємо новий цикл.');
        continue;
      }
      snapshot.observations=snapshot.observations.filter(o=>inScope(o.date,o.slot,finishedAt,period));
      // An interval that disappears from an otherwise successful response is unknown,
      // not evidence that availability vanished. Expired intervals are excluded.
      for(const old of markMissing(previous,snapshot,finishedAt,period)) await log(`${old.date} ${old.slot.baslangic}–${old.slot.bitis}: інтервал відсутній у відповіді; стан невідомий.`);
      const {changed,changes}=compare(previous,snapshot);
      for(const change of changes.filter(x=>x.before>0 && x.after>x.before)) {
        localSignal(s=>appendFileSync('logs/monitor.log',`[${timestamp()}] ${s}\n`,'utf8'));
        const line=`${timestamp()} | Hamzabeyli | ${change.date} | ${change.slot.baslangic}–${change.slot.bitis} | ${change.before} -> ${change.after} | AVAILABLE_INCREASE`;
        await append('data/available_slots.txt',line); await log(line);
      }
      if(changed) console.log(render(snapshot,new Date(),!previous,period,changes));
      await log(`Завершено: ${dates.length-snapshot.failed.length}/${dates.length} дат; ${snapshot.incomplete?'часткова перевірка':'перевірка повна'}.`);
      previous=snapshot; failures=snapshot.failed.length?Math.min(failures+1,6):0;
      if(once||stoppedByProtection) { if(snapshot.failed.length) process.exitCode=1; break; }
      let delay=halted?retryDelay:c.interval*2**failures;
      if(period) {
        const midnight=Date.parse(`${period.date}T00:00:00+03:00`);
        delay=Math.min(delay,Math.max(0,midnight+period.end*60000-Date.now()));
      }
      if(halted) await log(`Наступна перевірка не раніше ніж через ${Math.ceil(delay/1000)} с.`);
      await wait(delay,controller.signal);
    } while(!controller.signal.aborted);
  } catch(e) { if(!controller.signal.aborted) throw e; }
  finally {
    requestState.close();
    await log('Монітор зупинено.');
  }
}
main().catch(e=>{console.error(`Критична помилка: ${String(e)}`);process.exitCode=1;});
