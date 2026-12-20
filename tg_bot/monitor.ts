import { classify, contradictoryTotals, missingCoverage, type Slot } from '../src/model.js';
import { fallbackDates, istanbulDate } from '../src/core.js';
import { fetchDate } from '../src/http.js';
import { RequestCoordinator, type Outcome, type Result } from '../src/request-coordinator.js';
import { clockMinutes, dateLabel, inScope } from '../src/view.js';
import { Repository, type Tracking, type StoredSlot } from './database.js';
import { Logger } from '../src/logger.js';

import { localSignal, MetricsRecorder, notice } from '../src/metrics.js';
export type MonitorConfig = { interval: number; timeout: number; delay: number; periodInterval?: number; respectRetryAfter?: boolean; backoff?: boolean };
export function pollTickMs(config: MonitorConfig): number {
  return Math.min(1000, config.interval, config.periodInterval ?? config.interval);
}
function formatTime(minutes:number):string {return minutes===1440?'24:00':`${String(Math.floor(minutes/60)).padStart(2,'0')}:${String(minutes%60).padStart(2,'0')}`;}
function placeWordUk(n:number):string { const a=n%100,b=n%10; return a>=11 && a<=14 ? 'місць' : b===1 ? 'місце' : b>=2 && b<=4 ? 'місця' : 'місць'; }
export function trackingLabel(t:Tracking):string {
  return t.type==='GENERAL'?'Загальне відстеження':`Відстеження: ${dateLabel(t.date!)} ${formatTime(t.start!)}–${formatTime(t.end!)}`;
}
export function eligible(t:Tracking,date:string,slot:Slot,now:Date):boolean {
  if(!inScope(date,slot,now)) return false;
  if(t.type==='GENERAL') return true;
  const end=slot.bitis==='24:00'?1440:Number(slot.bitis.slice(0,2))*60+Number(slot.bitis.slice(3));
  return date===t.date && slot.baslangicDakika>=t.start! && end<=t.end!;
}
export function expired(t:Tracking,now:Date):boolean {
  if(t.type==='GENERAL') return false;
  const today=istanbulDate(now); return t.date!<today || (t.date===today && clockMinutes(now)>=t.end!);
}
const checkedTime = new Intl.DateTimeFormat('uk-UA',{
  timeZone:'Europe/Istanbul',dateStyle:'short',timeStyle:'medium',
});

export function formatAvailability(results:Map<string,Result>, now:Date, t?:Tracking):string {
  const lines:string[]=[];
  const time=(at:number)=>checkedTime.format(at)+' (TR)';
  const limits = [...results.values()].filter(result=>result.state==='rate_limited');
  const recovery = [...results.values()].find(result=>result.recovery)?.recovery;
  if (recovery?.phase==='stopped') {
    lines.push('⚠️ Моніторинг зупинено після повторних HTTP 429. Відновлення потребує рішення оператора.');
  } else if (recovery?.phase==='blocked') {
    lines.push('⚠️ Перевірки призупинено через помилку локального сховища.');
  } else if (recovery?.phase==='probe') {
    lines.push('⚠️ Моніторинг поступово відновлюється.',`Завершено кроків відновлення: ${recovery.steps} з ${recovery.total}.`);
  } else if (recovery?.phase==='cooldown' || limits.length) {
    lines.push(recovery && recovery.reason!=='rate_limit' ? '⚠️ Перевірки тимчасово призупинено.' : '⚠️ Сервіс тимчасово обмежив кількість запитів.');
  } else if (recovery?.phase==='normal') {
    lines.push('Моніторинг у звичайному режимі.');
  }
  if (recovery?.phase==='probe' || recovery?.phase==='cooldown' || (!recovery && limits.length)) {
    const next = Math.min(...[...results.values()].map(result=>result.recovery?.nextAt ?? result.nextAt ?? Infinity));
    if (Number.isFinite(next)) lines.push(`Наступна перевірка можлива не раніше ${time(next)}.`);
  }
  for(const [date,result] of [...results].sort(([a],[b])=>a.localeCompare(b))) {
    if (lines.length) lines.push('');
    lines.push(`📅 ${dateLabel(date)}`);
    if (result.receivedAt!==undefined) lines.push(`Остання успішна перевірка: ${time(result.receivedAt)}.`);
    if (result.error && result.state!=='rate_limited') lines.push(`⚠️ ${result.error}`);
    if (!result.data) {lines.push('⚠️ Актуальні дані відсутні.');continue;}
    const stale = result.state==='stale' || result.state==='rate_limited';
    const contradictory = contradictoryTotals(result.data);
    const relevant = result.data.dilimler.filter(s=>t?eligible(t,date,s,now):inScope(date,s,now));
    const partial = incompleteDate(result.data,date,now,t);
    if (result.restored) lines.push('⚠️ Останні відомі дані зі збереженого знімка.');
    else if (stale) lines.push('⚠️ Застарілі дані останньої успішної перевірки.');
    if (partial) lines.push('⚠️ Перевірка неповна. Доступність частини інтервалів невідома.');
    const available = contradictory ? [] : relevant.filter(s=>classify(s)==='AVAILABLE').sort((a,b)=>a.baslangicDakika-b.baslangicDakika);
    if (available.length) {
      const sum=available.reduce((n,s)=>n+s.kalan,0);
      lines.push(`${sum} ${placeWordUk(sum)}`);
      for(const s of available) lines.push(`${s.baslangic}–${s.bitis} — ${s.kalan} ${placeWordUk(s.kalan)}`);
    } else if (!stale && !partial) lines.push('Вільних місць наразі немає.');
  }
  return lines.join('\n') || '⚠️ Актуальні дані відсутні.';
}

function incompleteDate(data: NonNullable<Result['data']>, date: string, now: Date, tracking?: Tracking) {
  const floor = date === istanbulDate(now) ? clockMinutes(now) : -1;
  const include = (start:number,end:number) => start > floor &&
    (tracking?.type !== 'PERIOD' || (date === tracking.date && start >= tracking.start! && end <= tracking.end!));
  return contradictoryTotals(data) || missingCoverage(data,include)
    || data.dilimler.some(slot => (tracking ? eligible(tracking,date,slot,now) : inScope(date,slot,now)) && classify(slot)==='UNKNOWN');
}
export function chunks(text:string,max=3900):string[] {
  const result:string[]=[]; let part='';
  for(const line of text.split('\n')) {
    let rest=line;
    while(rest.length>max) {if(part){result.push(part);part='';}result.push(rest.slice(0,max));rest=rest.slice(max);}
    if(part && part.length+rest.length+1>max){result.push(part);part='';}
    part+=`${part?'\n':''}${rest}`;
  }
  if(part) result.push(part); return result;
}
export class SharedMonitor {
  private cyclePromise?: Promise<void>;
  private readonly requests: RequestCoordinator;
  private readonly pending: Outcome[] = [];
  private initialGeneral?: Outcome[];
  private readonly restoredShown = new Set<string>();

  constructor(
    private repo: Repository,
    private logger: Logger,
    private config: MonitorConfig,
    private signal: AbortSignal,
    client: typeof fetchDate = fetchDate,
    private now: () => Date = () => new Date(),
    private onExpire: (t: Tracking) => Promise<void> = async () => {},
    coordinator?: RequestCoordinator,
    private onDeliveryReady?: ()=>void,
    private metrics?: MetricsRecorder,
  ) {
    this.requests = coordinator ?? new RequestCoordinator({
      ...config, signal, client, now: () => now().valueOf(),
      logger,
      metrics,
      respectRetryAfter: config.respectRetryAfter,
      backoff: config.backoff,
    });
    this.requests.onOutcome(outcome=>{
      this.pending.push(outcome);
      const active=this.repo.list();
      const intervals=this.dateIntervals(fallbackDates(4,[],this.now()),active);
      const deferGeneral=this.initialGeneral && active.some(t=>!t.initialized && t.type==='GENERAL');
      if(deferGeneral)this.initialGeneral!.push(outcome);
      this.applyPending(deferGeneral ? active.filter(t=>t.initialized || t.type!=='GENERAL') : active,intervals);
    });
  }

  private dateIntervals(dates: string[], trackings: Tracking[]): Map<string,number> {
    const intervals = new Map<string,number>();
    for (const date of dates) {
      const general = trackings.some(t => t.type==='GENERAL');
      const period = trackings.some(t => t.type==='PERIOD' && t.date===date);
      if (general || period) intervals.set(date,Math.min(
        general ? this.config.interval : Infinity,
        period ? this.config.periodInterval ?? this.config.interval : Infinity,
      ));
    }
    return intervals;
  }

  async getDates(dates: string[]): Promise<Map<string,Result>> {
    const currentDates = fallbackDates(4,[],this.now());
    const intervals = this.dateIntervals(currentDates,this.repo.list().filter(t=>!expired(t,this.now())));
    const requested = new Map([...new Set(dates)].filter(date=>currentDates.includes(date))
      .map(date=>[date,intervals.get(date) ?? this.config.interval]));
    const snapshots = this.snapshots(requested);
    const unseen = [...snapshots].filter(([date,result])=>result.restored && result.data && !this.restoredShown.has(date));
    if (unseen.length) {
      for (const [date] of unseen) this.restoredShown.add(date);
      return snapshots;
    }
    await this.readDates(requested,'manual');
    return this.snapshots(requested);
  }

  private snapshots(intervals: Map<string,number>): Map<string,Result> {
    return new Map([...intervals].map(([date,interval])=>[date,this.requests.snapshot(date,interval)]));
  }

  private async readDates(intervals: Map<string,number>, reason: 'manual'|'background'): Promise<void> {
    const dates = [...intervals.keys()].sort((a,b)=>this.requests.dateDueAt(a,intervals.get(a)!) - this.requests.dateDueAt(b,intervals.get(b)!));
    await Promise.all(dates.map(date=>this.requests.request(date,intervals.get(date)!,reason)));
  }

  cycle(): Promise<void> {
    if (!this.cyclePromise) this.cyclePromise = this.performCycle().finally(()=>{this.cyclePromise=undefined;});
    return this.cyclePromise;
  }
  async sweepExpired():Promise<void> {
    for(const t of this.repo.list().filter(t=>expired(t,this.now()))) {
      // Expired records and pending notifications are removed together by foreign keys.
      if(!this.repo.remove(t.id,t.user_id))continue;
      try {await this.onExpire(t);} catch {this.logger.user(`user=${t.user_id} tracking=${t.id} action=expiry_notification_failed`, 'warn');}
      this.logger.user(`user=${t.user_id} tracking=${t.id} action=tracking_expired`);
    }
  }
  private async performCycle():Promise<void> {
    await this.sweepExpired();
    const now=this.now(), window=fallbackDates(4,[],now), active=this.repo.list();
    this.requests.keepDates(window);
    for (const date of this.restoredShown) if (!window.includes(date)) this.restoredShown.delete(date);
    const intervals=this.dateIntervals(window,active);
    if(!intervals.size){this.pending.length=0;return;}
    const due = new Map([...intervals].filter(([date,interval])=>this.requests.nextAt(date,interval)<=now.valueOf()));
    const initializing = active.some(t=>!t.initialized);
    if(!due.size && !this.pending.length && !initializing)return;
    this.initialGeneral=[];
    try {
      await this.readDates(due,'background');
    } finally {
      const batch=this.initialGeneral;
      this.initialGeneral=undefined;
      if(batch.length){
        this.pending.push(...batch);
        this.applyPending(this.repo.list().filter(t=>!t.initialized && t.type==='GENERAL'),intervals);
      }
    }
    this.applyPending(this.repo.list(),intervals);
    if(due.size) this.logger.debug('monitor',`Poll cycle: dates=${[...due.keys()].join(', ')}, trackings=${active.length}, requests=${this.requests.stats.requests}, successes=${this.requests.stats.successes}, errors=${this.requests.stats.errors}.`);
  }
  private applyPending(active:Tracking[],intervals:Map<string,number>) {
    const started=performance.now();
    let audible=false,queued=false;
    const results = this.pending.slice();
    const checked = this.now(), currentWindow = fallbackDates(4,[],checked);
    this.repo.transaction(()=>{
    for(const t of active) {
      if(!this.repo.get(t.id,t.user_id) || expired(t,checked)) continue;
      const trackDates=t.type==='GENERAL'?currentWindow:currentWindow.includes(t.date!)?[t.date!]:[];
      if(!trackDates.length) continue;
      const display=this.snapshots(new Map(trackDates.map(date=>[date,intervals.get(date) ?? this.config.interval])));
      const updates: [string,Result][] = results.filter(result=>display.has(result.date)).map(result=>[result.date,result]);
      const nowMs=checked.valueOf(), initial=!t.initialized, wasWaiting=t.status==='WAITING_FOR_DATE';
      if(initial) {
        // New subscribers can seed their baseline from current RAM data. Restored snapshots are display-only.
        for (const [date,result] of display) {
          if (!updates.some(([updated])=>updated===date) && (result.state==='fresh' || result.state==='partial')) updates.push([date,result]);
        }
        const ready = updates.some(([date,result])=>result.data && (result.state==='fresh' || result.state==='partial') &&
          (!wasWaiting || (date===t.date && result.data.dilimler.length>0 && !contradictoryTotals(result.data))));
        if(!ready) continue;
      }
        if(t.type==='GENERAL')this.repo.prune(t.id,currentWindow);
        if(initial) {
          const title=wasWaiting?'📅 Дата відкрита на TirParklari':'📅 Початковий стан';
          for(const text of chunks(`${title}\n${trackingLabel(t)}\n\n${formatAvailability(display,checked,t)}${notice()}`)) this.repo.enqueue(t.id,wasWaiting?'OPENED':'INITIAL',text,null,nowMs);
          queued=true;
          this.repo.initialized(t.id,nowMs);
        }
        const old=new Map(this.repo.slots(t.id).map(s=>[`${s.date}|${s.start}|${s.end}`,s]));
        const urgent:string[]=[];
        let urgentDetectedAt=nowMs;
        for(const [date,result] of updates) {
          if(!result.data || (result.state!=='fresh' && result.state!=='partial') || incompleteDate(result.data,date,checked,t)) {
            this.repo.invalidate(t.id,date);
            for (const prior of old.values()) if (prior.date===date) prior.comparable=0;
            continue;
          }
          const gapAt = display.get(date)?.gapAt ?? -Infinity;
          const comparable = (result.receivedAt ?? nowMs) > gapAt;
          const seen=new Set<string>();
          for(const s of result.data.dilimler.filter(s=>eligible(t,date,s,checked))) {
            const key=`${date}|${s.baslangic}|${s.bitis}`;seen.add(key);
            const prior=old.get(key);
            const count=classify(s)==='AVAILABLE'?s.kalan:0;
            if(initial && comparable && count>0 && results.some(r=>r.date===date && r.receivedAt===result.receivedAt))audible=true;
            if(!initial && comparable && prior?.comparable && (prior.checked_at ?? -Infinity) > gapAt && prior.count!==count) {
              const title=prior.count===0?'🟢 З’явилися вільні місця!':count===0?'🔴 Місця закінчилися.':count>prior.count?'🟢 З’явилися додаткові місця!':'🔄 Кількість місць зменшилася.';
              const detectedAt=result.receivedAt ?? nowMs;
              const text=`${title}\n${trackingLabel(t)}\n${dateLabel(date)} ${s.baslangic}–${s.bitis}: ${prior.count} → ${count}\nПеревірено: ${checkedTime.format(detectedAt)} (TR)`;
              this.repo.enqueue(t.id,'CHANGE',text+notice(),key,detectedAt);
              audible ||= count>prior.count;queued=true;
              this.logger.info('monitor',`${date} ${s.baslangic}-${s.bitis}: spots changed (${prior.count} -> ${count}).`);
              if(count>prior.count) {
                this.metrics?.count('slots_detected_total',1,{date,event:prior.count===0?'new':'increase'});
              }
              if(t.type==='PERIOD' && t.urgent && count>prior.count) {
                urgent.push(`${dateLabel(date)} ${s.baslangic}–${s.bitis}: ${prior.count} → ${count}`);
                urgentDetectedAt=Math.min(urgentDetectedAt,detectedAt);
              }
            }
            const checkedAt=result.receivedAt ?? nowMs;
            const row:StoredSlot={date,start:s.baslangic,end:s.bitis,count,comparable:comparable?1:0};
            this.repo.setSlot(t.id,row,checkedAt);
            old.set(key,{...row,checked_at:checkedAt});
          }
          for(const [key,prior] of old) if(prior.date===date && !seen.has(key)) {
            prior.comparable=0;
            this.repo.setSlot(t.id,prior,nowMs);
          }
        }
        if(urgent.length) for(const text of chunks(`🚨 УВАГА! З’ЯВИЛИСЯ ВІЛЬНІ МІСЦЯ!\n${trackingLabel(t)}\n${urgent.join('\n')}\nПеревірено: ${checkedTime.format(nowMs)} (TR)${notice()}`)) this.repo.enqueue(t.id,'URGENT',text,null,urgentDetectedAt);
      if(wasWaiting)this.logger.user(`user=${t.user_id} tracking=${t.id} action=tracking_activated`);
    }
    });
    this.pending.splice(0,results.length);
    this.metrics?.timing('event_processing_ms',performance.now()-started);
    if(audible) localSignal(this.metrics);
    if(queued)this.onDeliveryReady?.();
  }
}
