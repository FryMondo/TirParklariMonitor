import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bot, GrammyError } from 'grammy';
import { parseResponse, type Slot } from '../src/model.js';
import { HttpError, type fetchDate } from '../src/http.js';
import { Repository, type Delivery } from '../tg_bot/database.js';
import { DatabaseSync } from 'node:sqlite';
import { Logger } from '../src/logger.js';
import { eligible, expired, formatAvailability, pollTickMs, SharedMonitor } from '../tg_bot/monitor.js';
import { Notifications } from '../tg_bot/notifications.js';
import { makeBot, DRAFT_TTL_MS } from '../tg_bot/bot.js';
import { parsePeriod } from '../src/view.js';
import { RequestCoordinator } from '../src/request-coordinator.js';
import { openRequestState } from '../src/request-state.js';

const dirs:string[]=[];
function setup() {
  const dir=mkdtempSync(join(tmpdir(),'telegram-monitor-'));dirs.push(dir);
  const repo=new Repository(join(dir,'test.db')),logger=new Logger(30,join(dir,'logs'));
  const clock={value:new Date('2026-11-02T09:00:00Z')};
  return {dir,repo,logger,clock,now:()=>clock.value};
}
afterEach(()=>{for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});});
const source=JSON.parse(readFileSync(new URL('./fixtures/2026-11-04.json',import.meta.url),'utf8'));
const response=(count:number)=>{
  const raw=structuredClone(source);
  raw.gunKalan=raw.gunAlinabilir=count;
  for(const slot of raw.dilimler as Slot[]) {
    slot.kalan=slot.baslangic==='15:00'?count:0;
    slot.acik=slot.kalan>0;
    slot.kapali=false;
  }
  return parseResponse(raw,'2026-11-04');
};
const target=(slots:{start:string}[])=>slots.find(s=>s.start==='15:00');
function addUser(repo:Repository,id:number){repo.register(id,id,0);return repo.userId(id)!;}
const cfg={interval:1000,timeout:1000,delay:0};
const queued=(repo:Repository)=>repo.db.prepare('SELECT * FROM deliveries ORDER BY id').all() as Delivery[];

describe('SQLite та спільний монітор',()=>{
  it.each(['timeout','rate_limit'] as const)('обробляє швидку відповідь після TTL, коли друга дата дає %s',async error=>{
    const {repo,logger}=setup();
    vi.useFakeTimers({now:Date.parse('2026-11-02T09:00:00Z')});
    try {
      const u=addUser(repo,1), first='2026-11-04', second='2026-11-05';
      const id=repo.create(u,'PERIOD',first,0,1440,'ACTIVE',false,0);
      repo.create(u,'PERIOD',second,0,1440,'ACTIVE',false,0);
      let count=1, fail=false;
      const config={...cfg,periodInterval:10000,timeout:10000,delay:1000,respectRetryAfter:true};
      const client=vi.fn(async(day:string)=>{
        if(day===second && fail) {
          await new Promise(resolve=>setTimeout(resolve,10000));
          if(error==='rate_limit') throw new HttpError('HTTP 429',429,300000);
          throw new HttpError('тайм-аут',0,0,true,false,'timeout');
        }
        return {...response(count),gun:day};
      });
      const signal=new AbortController().signal;
      const requests=new RequestCoordinator({...config,signal,client,respectRetryAfter:true,wait:ms=>new Promise(resolve=>setTimeout(resolve,ms))});
      const sendMessage=vi.fn(async(_chat:number,_text:string)=>({message_id:1}));
      const changesSent=()=>sendMessage.mock.calls.filter(([,text])=>text.includes(' → '));
      const deliveries=new Notifications(repo,{sendMessage,deleteMessage:async()=>{}},logger);
      const monitor=new SharedMonitor(repo,logger,config,signal,client,()=>new Date(),undefined,requests,()=>{void deliveries.flush();});
      const initial=monitor.cycle();await vi.advanceTimersByTimeAsync(1000);await initial;
      await vi.advanceTimersByTimeAsync(10000);
      count=2;fail=true;
      const checkedAt=Date.now(), cycle=monitor.cycle();
      await vi.advanceTimersByTimeAsync(2000);
      expect(changesSent()).toHaveLength(1);
      expect(sendMessage.mock.calls.some(call=>String(call).includes('1 → 2'))).toBe(true);
      expect(await Promise.race([cycle.then(()=>true),Promise.resolve(false)])).toBe(false);
      await vi.advanceTimersByTimeAsync(9000);await cycle;
      expect(requests.snapshot(first,10000).state).toBe(error==='rate_limit'?'rate_limited':'stale');
      expect(target(repo.slots(id))).toMatchObject({count:2,checked_at:checkedAt,comparable:1});
      expect(changesSent()).toHaveLength(1);
      expect(client).toHaveBeenCalledTimes(4);
      const writes=vi.spyOn(repo,'setSlot');
      if(error==='rate_limit') {
        await monitor.cycle();
        expect(writes).not.toHaveBeenCalled();
        expect(client).toHaveBeenCalledTimes(4);
        await vi.advanceTimersByTimeAsync(300000);
        fail=false;count=3;
        const recovered=monitor.cycle();
        await vi.advanceTimersByTimeAsync(1000);
        await recovered;
        expect(target(repo.slots(id))).toMatchObject({count:3,comparable:1});
        expect(changesSent()).toHaveLength(1);
      } else {
        const refresh=monitor.cycle();await vi.advanceTimersByTimeAsync(0);await refresh;
        const applied=writes.mock.calls.length;
        await monitor.getDates([first]);await monitor.cycle();
        expect(writes).toHaveBeenCalledTimes(applied);
        expect(client).toHaveBeenCalledTimes(5);
        expect(changesSent()).toHaveLength(1);
      }
    } finally {repo.close();vi.useRealTimers();}
  });

  it('зберігає старт GET кожні 11 с при TTL 10 с, тікові 1 с і ненульовому часі HTTP',async()=>{
    const {repo,logger}=setup(), start=Date.parse('2026-11-02T09:00:00Z');
    vi.useFakeTimers({now:start});
    const cfgWithPeriod={...cfg,interval:60000,periodInterval:10000,delay:1000};
    const calls:number[]=[];
    const client=vi.fn(async()=>{
      calls.push(Date.now()-start);
      await new Promise(resolve=>setTimeout(resolve,100));
      return response(2);
    });
    const monitor=new SharedMonitor(repo,logger,cfgWithPeriod,new AbortController().signal,client,()=>new Date());
    repo.create(addUser(repo,1),'PERIOD','2026-11-04',0,1440,'ACTIVE',false,0);
    expect(pollTickMs(cfgWithPeriod)).toBe(1000);
    const timer=setInterval(()=>{void monitor.cycle();},pollTickMs(cfgWithPeriod));
    try {
      void monitor.cycle();
      await vi.advanceTimersByTimeAsync(23000);
      expect(calls).toEqual([0,11000,22000]);
    } finally {clearInterval(timer);repo.close();vi.useRealTimers();}
  });

  it('показує відновлений знімок без GET і після циклу відразу переходить у normal без probe',async()=>{
    const {dir,repo,logger,clock,now}=setup(), today='2026-11-04', tomorrow='2026-11-05';
    const signal=new AbortController().signal;
    const u=addUser(repo,1);
    const id=repo.create(u,'PERIOD',today,0,1440,'ACTIVE',false,0);
    const receivedAt=now().valueOf();
    let store=openRequestState(dir);
    const client=vi.fn(async(day:string)=>({...response(2),gun:day}));
    const make=(fetch:typeof fetchDate)=>new RequestCoordinator({...cfg,signal,store,client:fetch,now:()=>now().valueOf()});
    try {
      await new SharedMonitor(repo,logger,cfg,signal,client,now,undefined,make(client)).cycle();
      expect(target(repo.slots(id))).toMatchObject({count:2,comparable:1});
      store.save({reason:'rate_limit',until:receivedAt+300000,last429:receivedAt,strikes:1,successes:0});
      store.close();store=openRequestState(dir);repo.invalidateAfterRestart();
      clock.value=new Date(receivedAt+5000);
      const fresh=vi.fn(async(day:string)=>({...response(0),gun:day}));
      const monitor=new SharedMonitor(repo,logger,cfg,signal,fresh,now,undefined,make(fresh));
      const first=await monitor.getDates([today,tomorrow]);
      expect(first.get(today)).toMatchObject({restored:true,receivedAt,recovery:{phase:'normal'}});
      expect(formatAvailability(first,now())).toContain('Останні відомі дані зі збереженого знімка');
      expect(fresh).not.toHaveBeenCalled();
      await monitor.cycle();
      const second=formatAvailability(await monitor.getDates([today,tomorrow]),now());
      expect(second).toContain('Моніторинг у звичайному режимі.');
      expect(fresh).toHaveBeenCalledTimes(2);
      expect(queued(repo).filter(d=>d.kind==='CHANGE' || d.kind==='URGENT')).toHaveLength(0);
    } finally {store.close();repo.close();}
  });
  it('без активних відстежень не опитує API, а нові періоди використовують свіжий ручний результат',async()=>{
    const {repo,logger,now}=setup();
    const client=vi.fn(async()=>response(2));
    const monitor=new SharedMonitor(repo,logger,{...cfg,interval:300000},new AbortController().signal,client,now);
    await monitor.cycle();expect(client).not.toHaveBeenCalled();
    await monitor.getDates(['2026-11-04']);
    const user=addUser(repo,1);
    repo.create(user,'PERIOD','2026-11-04',14*60,16*60,'ACTIVE',false,0);
    repo.create(user,'PERIOD','2026-11-04',15*60,17*60,'ACTIVE',false,0);
    await monitor.cycle();
    expect(client).toHaveBeenCalledTimes(1);
    expect(queued(repo).filter(d=>d.kind==='INITIAL')).toHaveLength(2);
    repo.close();
  });
  it('позначає застарілі, обмежені та часткові дані і показує час останньої відповіді',()=>{
    const checked=Date.parse('2026-11-02T09:00:00Z');
    const displayed=formatAvailability(new Map([
      ['2026-11-03',{state:'rate_limited',nextAt:checked+300000}],
      ['2026-11-04',{state:'rate_limited',nextAt:checked+300000,data:response(2),receivedAt:checked}],
      ['2026-11-05',{state:'partial',data:{...response(0),gun:'2026-11-05',dilimler:[]},receivedAt:checked}],
    ]),new Date(checked+60000));
    expect(displayed.match(/Сервіс тимчасово/g)).toHaveLength(1);
    expect(displayed).toContain('12:05:00');
    expect(displayed).toContain('12:00:00');
    expect(displayed).not.toContain('12:01:00');
    expect(displayed).toContain('Застарілі дані');
    expect(displayed).toContain('Актуальні дані відсутні');
    expect(displayed).toContain('Перевірка неповна');
    expect(displayed).not.toContain('Вільних місць наразі немає');
  });
  it('зберігає старий стан за порожньої відповіді та відновлює порівняння з нової перевірки',async()=>{
    const {repo,logger,clock,now}=setup(),u=addUser(repo,1);
    const id=repo.create(u,'PERIOD','2026-11-04',0,1440,'ACTIVE',false,0);
    let value=2;
    const client=vi.fn(async()=>value<0 ? {...response(0),dilimler:[]} : response(value));
    const monitor=new SharedMonitor(repo,logger,cfg,new AbortController().signal,client,now);
    const cycle=async (count:number)=>{value=count;clock.value=new Date(clock.value.valueOf()+1000);await monitor.cycle();};
    await cycle(2);await cycle(-1);
    expect(repo.slots(id).find(s=>s.start==='15:00')).toMatchObject({count:2,comparable:0});
    await cycle(0);
    expect(queued(repo).filter(d=>d.kind==='CHANGE')).toHaveLength(0);
    await cycle(3);
    expect(queued(repo).filter(d=>d.kind==='CHANGE').map(d=>d.text)).toEqual([expect.stringContaining('0 → 3')]);
    repo.close();
  });
  it('із коротшим налаштованим інтервалом перевіряє тільки потрібну дату',async()=>{
    const {repo,logger,clock,now}=setup(),u=addUser(repo,1),v=addUser(repo,2),g=addUser(repo,3);
    repo.create(u,'PERIOD','2026-11-04',0,1440,'ACTIVE',false,0);
    repo.create(v,'PERIOD','2026-11-04',0,1440,'ACTIVE',false,0);
    const general=repo.create(g,'GENERAL',null,null,null,'ACTIVE',false,0);
    const client=vi.fn(async(date:string)=>({...response(2),gun:date})) as unknown as typeof fetchDate;
    const monitor=new SharedMonitor(repo,logger,{...cfg,interval:300000,periodInterval:1000},new AbortController().signal,client,now);
    await monitor.cycle();expect(client).toHaveBeenCalledTimes(4);
    clock.value=new Date(clock.value.valueOf()+999);await monitor.cycle();expect(client).toHaveBeenCalledTimes(4);
    clock.value=new Date(clock.value.valueOf()+1);await monitor.cycle();expect(client).toHaveBeenCalledTimes(5);
    expect(vi.mocked(client).mock.calls.at(-1)?.[0]).toBe('2026-11-04');
    expect(queued(repo).filter(d=>d.tracking_id===general && d.kind==='INITIAL')).toHaveLength(1);
    repo.close();
  });
  it('об’єднує ручний запит із фоновим циклом для тієї самої дати',async()=>{
    const {repo,logger,now}=setup(),u=addUser(repo,1);
    repo.create(u,'PERIOD','2026-11-04',0,1440,'ACTIVE',false,0);
    const general=repo.create(u,'GENERAL',null,null,null,'ACTIVE',false,0);
    let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
    let first=true;const client=vi.fn(async(date:string)=>{if(first){first=false;await gate;}return {...response(2),gun:date};}) as unknown as typeof fetchDate;
    const monitor=new SharedMonitor(repo,logger,{...cfg,interval:300000,periodInterval:1000},new AbortController().signal,client,now);
    const cycle=monitor.cycle(), manual=monitor.getDates(['2026-11-04']);release();await Promise.all([cycle,manual]);
    expect(repo.get(general)?.initialized).toBe(1);expect(client).toHaveBeenCalledTimes(4);repo.close();
  });
  it('повторює перевірку дати після помилки через штатний інтервал',async()=>{
    const {repo,logger,clock,now}=setup(),u=addUser(repo,1);repo.create(u,'PERIOD','2026-11-04',0,1440,'ACTIVE',false,0);
    const client=vi.fn(async()=>{throw new HttpError('HTTP 400',400);}) as unknown as typeof fetchDate;
    const monitor=new SharedMonitor(repo,logger,cfg,new AbortController().signal,client,now);
    await monitor.cycle();clock.value=new Date(clock.value.valueOf()+999);await monitor.cycle();expect(client).toHaveBeenCalledTimes(1);
    clock.value=new Date(clock.value.valueOf()+1);await monitor.cycle();expect(client).toHaveBeenCalledTimes(2);repo.close();
  });
  it('зберігає користувачів, унікальне загальне відстеження і перевіряє власника',()=>{
    const {repo}=setup(),u=addUser(repo,101),other=addUser(repo,202);
    expect(repo.register(101,101,2)).toBe(false);
    const id=repo.create(u,'GENERAL',null,null,null,'ACTIVE',false,0);
    expect(()=>repo.create(u,'GENERAL',null,null,null,'ACTIVE',false,0)).toThrow();
    expect(repo.remove(id,other)).toBe(false);expect(repo.get(id,u)).toBeDefined();
    expect(repo.remove(id,u)).toBe(true);
    const next=repo.create(u,'GENERAL',null,null,null,'ACTIVE',false,0);expect(next).toBeGreaterThan(id);repo.close();
  });
  it('для двох користувачів запитує дату один раз, зберігає початковий стан і зміни',async()=>{
    const {repo,logger,clock,now}=setup(),u=addUser(repo,1),v=addUser(repo,2);
    const a=repo.create(u,'PERIOD','2026-11-04',0,1440,'ACTIVE',true,0);
    repo.create(v,'PERIOD','2026-11-04',0,1440,'ACTIVE',false,0);
    let count=2;const client=vi.fn(async()=>response(count)) as unknown as typeof fetchDate;
    const monitor=new SharedMonitor(repo,logger,cfg,new AbortController().signal,client,now);
    await Promise.all([monitor.cycle(),monitor.cycle()]);expect(client).toHaveBeenCalledTimes(1);
    expect(repo.pending(clock.value.valueOf()).filter(d=>d.kind==='INITIAL')).toHaveLength(2);
    await monitor.cycle();expect(queued(repo).filter(d=>d.kind==='CHANGE')).toHaveLength(0);
    count=4;clock.value=new Date(clock.value.valueOf()+1000);await monitor.cycle();
    const pending=queued(repo);expect(pending.filter(d=>d.kind==='CHANGE')).toHaveLength(2);
    expect(pending.every(d=>!/відстеження\s*#\d+/iu.test(d.text))).toBe(true);
    expect(pending.filter(d=>d.kind==='URGENT')).toHaveLength(1);expect(pending.find(d=>d.kind==='URGENT')?.tracking_id).toBe(a);
    repo.close();
  });
  it('майбутня дата активується лише після успішної відповіді, а минула очищується',async()=>{
    const {repo,logger,clock,now}=setup(),u=addUser(repo,1);
    const id=repo.create(u,'PERIOD','2026-11-04',14*60,16*60,'WAITING_FOR_DATE',false,0);
    const client=vi.fn(async()=>response(1)) as unknown as typeof fetchDate;
    const monitor=new SharedMonitor(repo,logger,cfg,new AbortController().signal,client,now);
    clock.value=new Date('2026-10-30T09:00:00Z');await monitor.cycle();expect(client).not.toHaveBeenCalled();
    clock.value=new Date('2026-11-01T21:00:00Z');await monitor.cycle();expect(repo.get(id,u)?.status).toBe('ACTIVE');
    expect(repo.pending(clock.value.valueOf()).some(d=>d.kind==='OPENED')).toBe(true);
    clock.value=new Date('2026-11-04T13:00:00Z');expect(expired(repo.get(id,u)!,clock.value)).toBe(true);
    await monitor.sweepExpired();expect(repo.get(id,u)).toBeUndefined();expect(repo.pending(clock.value.valueOf())).toHaveLength(0);repo.close();
  });
  it('після помилки та невідомого стану не вигадує події',async()=>{
    const {repo,logger,now,clock}=setup(),u=addUser(repo,1),id=repo.create(u,'PERIOD','2026-11-04',0,1440,'ACTIVE',false,0);
    let mode='ok'; const client=vi.fn(async()=>{if(mode==='error')throw new HttpError('HTTP 400',400);if(mode==='unknown'){const r=response(2);r.dilimler.find(s=>s.baslangic==='15:00')!.acik=false;return r;}return response(mode==='increase'?4:2);}) as unknown as typeof fetchDate;
    const monitor=new SharedMonitor(repo,logger,cfg,new AbortController().signal,client,now);
    const slot=()=>repo.slots(id).find(s=>s.start==='15:00');
    await monitor.cycle();clock.value=new Date(clock.value.valueOf()+1000);mode='error';await monitor.cycle();expect(slot()).toMatchObject({count:2,comparable:0});
    clock.value=new Date(clock.value.valueOf()+30000);mode='increase';await monitor.cycle();expect(queued(repo).filter(d=>d.kind==='CHANGE')).toHaveLength(0);
    clock.value=new Date(clock.value.valueOf()+1000);mode='unknown';await monitor.cycle();expect(slot()).toMatchObject({count:4,comparable:0});repo.close();
  });
  it('записує появу, зменшення, зникнення та повернення без дублікатів',async()=>{
    const {repo,logger,now,clock}=setup(),u=addUser(repo,1);repo.create(u,'PERIOD','2026-11-04',0,1440,'ACTIVE',true,0);
    let count=0; const client=vi.fn(async()=>response(count)) as unknown as typeof fetchDate;
    const monitor=new SharedMonitor(repo,logger,cfg,new AbortController().signal,client,now);
    for(const value of [0,3,3,2,0,1]) {count=value;clock.value=new Date(clock.value.valueOf()+1000);await monitor.cycle();}
    const events=queued(repo), changes=events.filter(d=>d.kind==='CHANGE');
    expect(changes).toHaveLength(4);
    expect(changes.map(d=>d.text)).toEqual([expect.stringContaining('0 → 3'),expect.stringContaining('3 → 2'),expect.stringContaining('2 → 0'),expect.stringContaining('0 → 1')]);
    expect(events.filter(d=>d.kind==='URGENT')).toHaveLength(2);repo.close();
  });
  it('дотримується Retry-After для 429 при respectRetryAfter=true',async()=>{
    const {repo,logger,clock,now}=setup(),u=addUser(repo,1);repo.create(u,'PERIOD','2026-11-04',0,1440,'ACTIVE',false,0);
    const client=vi.fn(async()=>{throw new HttpError('HTTP 429',429,600000);}) as unknown as typeof fetchDate;
    const monitor=new SharedMonitor(repo,logger,{...cfg,respectRetryAfter:true},new AbortController().signal,client,now);
    await monitor.cycle();await monitor.cycle();expect(client).toHaveBeenCalledTimes(1);
    clock.value=new Date(clock.value.valueOf()+600001);await monitor.cycle();expect(client).toHaveBeenCalledTimes(2);repo.close();
  });
  it('після 429 на іншій даті замінює базову лінію без хибного сповіщення',async()=>{
    const {repo,logger,clock,now}=setup(),u=addUser(repo,1);
    const id=repo.create(u,'PERIOD','2026-11-04',0,1440,'ACTIVE',true,0);
    let count=2;
    const client=vi.fn(async (date:string)=>{
      if(date==='2026-11-05') throw new HttpError('HTTP 429',429,300000);
      return response(count);
    });
    const monitor=new SharedMonitor(repo,logger,{...cfg,interval:300000,respectRetryAfter:true},new AbortController().signal,client,now);
    await monitor.cycle();
    clock.value=new Date(clock.value.valueOf()+1000);
    await monitor.getDates(['2026-11-05']);
    const pending=await monitor.getDates(['2026-11-04']);
    expect(pending.get('2026-11-04')).toMatchObject({state:'rate_limited'});
    expect(client).toHaveBeenCalledTimes(2);
    count=0;
    clock.value=new Date(clock.value.valueOf()+300000);
    await monitor.cycle();
    expect(repo.slots(id).find(s=>s.start==='15:00')).toMatchObject({count:0,comparable:1});
    expect(queued(repo).filter(d=>d.kind==='CHANGE' || d.kind==='URGENT')).toHaveLength(0);
    repo.close();
  });
  it('відновлює збережений стан після перезапуску без повторних подій',async()=>{
    const x=setup(),u=addUser(x.repo,1);x.repo.create(u,'PERIOD','2026-11-04',0,1440,'ACTIVE',false,0);
    const client=vi.fn(async()=>response(2)) as unknown as typeof fetchDate;
    await new SharedMonitor(x.repo,x.logger,cfg,new AbortController().signal,client,x.now).cycle();x.repo.close();
    const repo=new Repository(join(x.dir,'test.db'));
    repo.invalidateAfterRestart();
    expect(repo.list(u)).toHaveLength(1);
    await new SharedMonitor(repo,x.logger,cfg,new AbortController().signal,async()=>response(0),x.now).cycle();
    expect(repo.pending(x.now().valueOf()).filter(d=>d.kind==='INITIAL')).toHaveLength(1);
    expect(repo.pending(x.now().valueOf()).filter(d=>d.kind==='CHANGE')).toHaveLength(0);repo.close();
  });
  it('при турецькій півночі додає нову дату без подій про зникнення старої',async()=>{
    const {repo,logger,clock,now}=setup(),u=addUser(repo,1),id=repo.create(u,'GENERAL',null,null,null,'ACTIVE',false,0);
    clock.value=new Date('2026-11-02T20:59:00Z');
    const client=vi.fn(async(date:string)=>({...response(2),gun:date})) as unknown as typeof fetchDate;
    const monitor=new SharedMonitor(repo,logger,cfg,new AbortController().signal,client,now);
    await monitor.cycle();clock.value=new Date('2026-11-02T21:00:01Z');await monitor.cycle();
    expect(queued(repo).filter(d=>d.kind==='CHANGE')).toHaveLength(0);
    expect(repo.slots(id).some(s=>s.date==='2026-11-02')).toBe(false);
    expect(repo.slots(id).some(s=>s.date==='2026-11-06')).toBe(true);repo.close();
  });
  it('використовує повне входження для Telegram-періоду та 24:00',()=>{
    const {repo}=setup(),u=addUser(repo,1),id=repo.create(u,'PERIOD','2026-11-04',15*60+1,16*60,'ACTIVE',false,0),t=repo.get(id)!;
    expect(eligible(t,'2026-11-04',response(2).dilimler.find(s=>s.baslangic==='15:00')!,new Date('2026-11-02T09:00Z'))).toBe(false);
    expect(parsePeriod('2026-11-04','23:00-24:00').end).toBe(1440);
    expect(formatAvailability(new Map([['2026-11-04',{error:'offline'}]]),new Date())).toContain('Актуальні дані відсутні');repo.close();
  });
});

describe('Доставка Telegram',()=>{
  it('прибирає номер зі старого повідомлення в черзі перед надсиланням',async()=>{
    const {repo,logger,now}=setup(),u=addUser(repo,1),id=repo.create(u,'GENERAL',null,null,null,'ACTIVE',false,0),ts=now().valueOf();
    const sender={sendMessage:vi.fn(async()=>({message_id:1})),deleteMessage:vi.fn(async()=>true)};
    repo.enqueue(id,'INITIAL','📅 Початковий стан — відстеження #123\nВільні місця',null,ts);
    await new Notifications(repo,sender,logger,()=>ts).flush();
    expect(sender.sendMessage).toHaveBeenCalledWith(1,'📅 Початковий стан — відстеження\nВільні місця');repo.close();
  });
  it('зберігає id нового повідомлення і видаляє лише попереднє того ж інтервалу',async()=>{
    const {repo,logger,now}=setup(),u=addUser(repo,1),id=repo.create(u,'GENERAL',null,null,null,'ACTIVE',false,0),ts=now().valueOf();
    let mid=0;const sender={sendMessage:vi.fn(async()=>({message_id:++mid})),deleteMessage:vi.fn(async()=>true)};
    const n=new Notifications(repo,sender,logger,()=>ts);
    repo.enqueue(id,'INITIAL','initial',null,ts);repo.enqueue(id,'CHANGE','first','a',ts);repo.enqueue(id,'CHANGE','other','b',ts);await n.flush();
    repo.enqueue(id,'CHANGE','second','a',ts);await n.flush();
    expect(sender.deleteMessage).toHaveBeenCalledTimes(1);expect(sender.deleteMessage).toHaveBeenCalledWith(1,2);
    expect(repo.lastMessage(id,1,'a')?.message_id).toBe(4);expect(repo.lastMessage(id,1,'b')?.message_id).toBe(3);repo.close();
  });
  it('не втрачає невизначене відправлення і не повторює його після перезапуску',async()=>{
    const x=setup(),u=addUser(x.repo,1),id=x.repo.create(u,'GENERAL',null,null,null,'ACTIVE',false,0),ts=x.now().valueOf();
    x.repo.enqueue(id,'CHANGE','change','a',ts);
    const sender={sendMessage:vi.fn(async()=>{throw new Error('network');}),deleteMessage:vi.fn(async()=>true)};
    await new Notifications(x.repo,sender,x.logger,()=>ts).flush();expect(x.repo.pending(ts)).toHaveLength(0);x.repo.close();
    const repo=new Repository(join(x.dir,'test.db'));await new Notifications(repo,sender,x.logger,()=>ts).flush();
    expect(sender.sendMessage).toHaveBeenCalledTimes(1);
    expect(repo.db.prepare('SELECT status FROM deliveries').get()?.status).toBe('UNCERTAIN');repo.close();
  });
  it('зберігає порядок змін одного інтервалу, коли попередня доставка невизначена',async()=>{
    const {repo,logger,now}=setup(),u=addUser(repo,1),id=repo.create(u,'GENERAL',null,null,null,'ACTIVE',false,0),ts=now().valueOf();
    const sender={sendMessage:vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue({message_id:10}),deleteMessage:vi.fn(async()=>true)};
    const n=new Notifications(repo,sender,logger,()=>ts);
    repo.enqueue(id,'CHANGE','first','a',ts);repo.enqueue(id,'CHANGE','second','a',ts);repo.enqueue(id,'CHANGE','other','b',ts);
    await n.flush();expect(sender.sendMessage.mock.calls.map(x=>x[1])).toEqual(['first','other']);
    expect(repo.uncertainCount(u)).toBe(1);repo.retryUncertain(u);await n.flush();
    expect(sender.sendMessage.mock.calls.map(x=>x[1])).toEqual(['first','other','first','second']);repo.close();
  });
  it('продовжує доставку, якщо видалення попереднього повідомлення не вдалося',async()=>{
    const {repo,logger,now}=setup(),u=addUser(repo,1),id=repo.create(u,'GENERAL',null,null,null,'ACTIVE',false,0),ts=now().valueOf();
    let count=0;const sender={sendMessage:vi.fn(async()=>({message_id:++count})),deleteMessage:vi.fn(async()=>{throw new Error('cannot delete');})};
    const n=new Notifications(repo,sender,logger,()=>ts);repo.enqueue(id,'CHANGE','old','a',ts);await n.flush();
    repo.enqueue(id,'CHANGE','new','a',ts);repo.enqueue(id,'CHANGE','other','b',ts);await n.flush();
    expect(repo.lastMessage(id,1,'a')?.message_id).toBe(2);expect(repo.lastMessage(id,1,'b')?.message_id).toBe(3);
    expect(repo.pending(ts)).toHaveLength(0);repo.close();
  });
  it('повторює явно відхилене 429 після retry_after',async()=>{
    const x=setup(),u=addUser(x.repo,1),id=x.repo.create(u,'GENERAL',null,null,null,'ACTIVE',false,0);let ts=x.now().valueOf();
    x.repo.enqueue(id,'CHANGE','change','a',ts);
    const error=new GrammyError('limited',{ok:false,error_code:429,description:'retry',parameters:{retry_after:20}},'sendMessage',{});
    const sender={sendMessage:vi.fn().mockRejectedValueOnce(error).mockResolvedValue({message_id:55}),deleteMessage:vi.fn(async()=>true)};
    const n=new Notifications(x.repo,sender,x.logger,()=>ts);await n.flush();x.repo.enqueue(id,'CHANGE','another','b',ts);await n.flush();expect(sender.sendMessage).toHaveBeenCalledTimes(1);
    ts+=20000;await n.flush();expect(sender.sendMessage).toHaveBeenCalledTimes(3);expect(x.repo.lastMessage(id,1,'a')?.message_id).toBe(55);x.repo.close();
  });
  it('записує detection_to_telegram_sent_ms та telegram_deliveries_total у MetricsRecorder',async()=>{
    const x=setup(),u=addUser(x.repo,1),id=x.repo.create(u,'GENERAL',null,null,null,'ACTIVE',false,0);
    const detectedAt=x.now().valueOf();
    const {MetricsRecorder}=await import('../src/metrics.js');
    const metrics=new MetricsRecorder({dir:join(x.dir,'logs'),mode:'mock',session:'s_tg',now:()=>new Date(detectedAt+350)});
    x.repo.enqueue(id,'CHANGE','slot changed','a',detectedAt);
    const sender={sendMessage:vi.fn(async()=>({message_id:77})),deleteMessage:vi.fn(async()=>true)};
    await new Notifications(x.repo,sender,x.logger,()=>detectedAt+350,metrics).flush();
    const lines=readFileSync(metrics.file,'utf8').trim().split('\n').map(l=>JSON.parse(l));
    expect(lines.find(l=>l.name==='detection_to_telegram_sent_ms')?.value).toBe(350);
    expect(lines.find(l=>l.name==='telegram_deliveries_total')).toMatchObject({value:1,tags:{kind:'CHANGE',result:'sent'}});
    x.repo.close();
  });
  it.each(['grammy', 'plain'] as const)('при Telegram 403 Forbidden (%s) деактивує трекінги користувача, чистить його чергу і не блокує інших',async variant=>{
    const x=setup(),blocked=addUser(x.repo,101),active=addUser(x.repo,202),ts=x.now().valueOf();
    const b1=x.repo.create(blocked,'GENERAL',null,null,null,'ACTIVE',false,ts);
    const b2=x.repo.create(blocked,'PERIOD','2026-11-04',12*60,14*60,'ACTIVE',false,ts);
    const a1=x.repo.create(active,'GENERAL',null,null,null,'ACTIVE',false,ts);
    x.repo.enqueue(b1,'CHANGE','blocked-1','k1',ts);
    x.repo.enqueue(b2,'CHANGE','blocked-2','k2',ts);
    x.repo.enqueue(a1,'CHANGE','active-1','k3',ts);
    const err403=variant==='grammy'
      ? new GrammyError('Forbidden',{ok:false,error_code:403,description:'Forbidden: bot was blocked by the user'},'sendMessage',{})
      : Object.assign(new Error('Forbidden: bot was blocked by the user'),{error_code:403});
    const sender={
      sendMessage:vi.fn(async(chat:number)=>{if(chat===101)throw err403;return {message_id:99};}),
      deleteMessage:vi.fn(async()=>true),
    };
    await new Notifications(x.repo,sender,x.logger,()=>ts).flush();
    expect(x.repo.list(blocked)).toHaveLength(0);
    expect(x.repo.uncertainCount(blocked)).toBe(0);
    expect(x.repo.db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE user_id=?').get(blocked)?.n).toBe(0);
    expect(x.repo.list(active)).toHaveLength(1);
    expect(sender.sendMessage).toHaveBeenCalledTimes(2);
    expect(sender.sendMessage).toHaveBeenLastCalledWith(202,'active-1');
    const usersLog=readFileSync(join(x.dir,'logs','users.log'),'utf8');
    expect(usersLog).toContain('action=user_blocked_bot removed_trackings=2 cleared_deliveries=2');
    x.repo.close();
  });
  it('ставить onExpire-сповіщення в чергу Notifications із підтримкою 429 retry_after та 403',async()=>{
    const x=setup(),u1=addUser(x.repo,10),u2=addUser(x.repo,20);
    let ts=x.now().valueOf();
    const error429=new GrammyError('limited',{ok:false,error_code:429,description:'retry',parameters:{retry_after:15}},'sendMessage',{});
    const error403=new GrammyError('blocked',{ok:false,error_code:403,description:'bot was blocked'},'sendMessage',{});
    const u2Track=x.repo.create(u2,'GENERAL',null,null,null,'ACTIVE',false,ts);
    const sender={
      sendMessage:vi.fn()
        .mockRejectedValueOnce(error429)
        .mockResolvedValueOnce({message_id:1})
        .mockRejectedValueOnce(error403),
      deleteMessage:vi.fn(async()=>true),
    };
    const n=new Notifications(x.repo,sender,x.logger,()=>ts);
    try {
      n.enqueueExpired(u1,'⏱ Період завершено.');
      n.enqueueExpired(u2,'⏱ Інший період завершено.');
      await n.flush();
      expect(sender.sendMessage).toHaveBeenCalledTimes(1);
      expect(x.repo.rateLimitedUntil(ts)).toBe(ts+15000);
      await n.flush();
      expect(sender.sendMessage).toHaveBeenCalledTimes(1);
      ts+=15000;
      await n.flush();
      expect(sender.sendMessage).toHaveBeenCalledTimes(3);
      expect(x.repo.list(u2)).toHaveLength(0);
      expect(x.repo.get(u2Track,u2)).toBeUndefined();
      expect(x.repo.db.prepare('SELECT COUNT(*) AS n FROM deliveries').get()?.n).toBe(0);
    } finally {x.repo.close();}
  });
  it('виконує прямий пошук Repository.get(id, userId) і мігрує схему SQLite v1 -> v2 зі збереженням доставок',()=>{
    const x=setup(),u1=addUser(x.repo,1),u2=addUser(x.repo,2);
    const t1=x.repo.create(u1,'GENERAL',null,null,null,'ACTIVE',false,0);
    expect(x.repo.get(t1)).toMatchObject({id:t1,user_id:u1});
    expect(x.repo.get(t1,u1)).toMatchObject({id:t1,user_id:u1});
    expect(x.repo.get(t1,u2)).toBeUndefined();
    expect(x.repo.get(99999,u1)).toBeUndefined();
    x.repo.close();

    const v1Dir=mkdtempSync(join(tmpdir(),'telegram-v1-'));dirs.push(v1Dir);
    const v1Path=join(v1Dir,'legacy.db');
    const raw=new DatabaseSync(v1Path);
    raw.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE users (id INTEGER PRIMARY KEY, telegram_user_id INTEGER NOT NULL UNIQUE, chat_id INTEGER NOT NULL, created_at INTEGER NOT NULL, last_active INTEGER NOT NULL);
      CREATE TABLE trackings (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, type TEXT NOT NULL CHECK(type IN ('GENERAL','PERIOD')), date TEXT, start INTEGER, end INTEGER, status TEXT NOT NULL CHECK(status IN ('ACTIVE','WAITING_FOR_DATE')), urgent INTEGER NOT NULL DEFAULT 0, initialized INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE UNIQUE INDEX one_general ON trackings(user_id) WHERE type='GENERAL';
      CREATE INDEX tracking_user ON trackings(user_id); CREATE INDEX tracking_status_date ON trackings(status,date);
      CREATE TABLE slot_states (tracking_id INTEGER NOT NULL REFERENCES trackings(id) ON DELETE CASCADE, date TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL, count INTEGER NOT NULL, comparable INTEGER NOT NULL, checked_at INTEGER NOT NULL, PRIMARY KEY(tracking_id,date,start,end));
      CREATE TABLE notification_messages (tracking_id INTEGER NOT NULL REFERENCES trackings(id) ON DELETE CASCADE, chat_id INTEGER NOT NULL, slot_key TEXT NOT NULL, message_id INTEGER NOT NULL, sent_at INTEGER NOT NULL, PRIMARY KEY(tracking_id,chat_id,slot_key));
      CREATE TABLE deliveries (id INTEGER PRIMARY KEY, tracking_id INTEGER NOT NULL REFERENCES trackings(id) ON DELETE CASCADE, kind TEXT NOT NULL, text TEXT NOT NULL, slot_key TEXT, created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'PENDING');
      CREATE INDEX delivery_pending ON deliveries(status,next_at,id);
      INSERT INTO users VALUES(1,111,111,0,0);
      INSERT INTO trackings VALUES(1,1,'GENERAL',NULL,NULL,NULL,'ACTIVE',0,1,0,0);
      INSERT INTO deliveries(id,tracking_id,kind,text,slot_key,created_at) VALUES(7,1,'CHANGE','kept','k1',100);
      PRAGMA user_version=1;`);
    raw.close();

    const migrated=new Repository(v1Path);
    try {
      expect((migrated.db.prepare('PRAGMA user_version').get() as {user_version:number}).user_version).toBe(2);
      expect(migrated.pending(1000)).toEqual([expect.objectContaining({id:7,tracking_id:1,user_id:1,chat_id:111,text:'kept'})]);
      migrated.enqueueUser(1,'EXPIRED','done',200);
      expect(migrated.pending(1000)).toHaveLength(2);
    } finally {migrated.close();}
  });
});

describe('Telegram UI через mock Bot API',()=>{
  it('реєструє один раз, скасовує введення, підтверджує майбутній період і захищає чужі дії',async()=>{
    const {repo,logger,now,clock}=setup();
    const bot=new Bot('123:fake',{botInfo:{id:123,is_bot:true,first_name:'Test',username:'test_bot',can_join_groups:true,can_read_all_group_messages:false,supports_inline_queries:false,can_connect_to_business:false,has_main_web_app:false,has_topics_enabled:false,allows_users_to_create_topics:false,can_manage_bots:false,supports_join_request_queries:false}});
    const sent:string[]=[], markups:unknown[]=[];
    bot.api.config.use(async (_prev,method,payload)=>{
      if(method==='sendMessage') {const p=payload as {chat_id:number;text:string;reply_markup?:unknown};sent.push(p.text);markups.push(p.reply_markup);return {ok:true,result:{message_id:sent.length,date:0,chat:{id:p.chat_id,type:'private'},text:p.text}} as never;}
      return {ok:true,result:true} as never;
    });
    const monitor=new SharedMonitor(repo,logger,cfg,new AbortController().signal,vi.fn() as unknown as typeof fetchDate,now);
    const notifications=new Notifications(repo,bot.api,logger,()=>now().valueOf());
    makeBot(bot,repo,logger,monitor,notifications,false,now,()=>{});
    let update=0;
    const msg=async(user:number,text:string,chatType='private')=>bot.handleUpdate({update_id:++update,message:{message_id:update,date:0,chat:{id:user,type:chatType},from:{id:user,is_bot:false,first_name:'User'},text,entities:text.startsWith('/')?[{type:'bot_command',offset:0,length:text.length}]:[]}} as never);
    const callback=async(user:number,data:string)=>bot.handleUpdate({update_id:++update,callback_query:{id:String(update),from:{id:user,is_bot:false,first_name:'User'},chat_instance:'test',data,message:{message_id:1,date:0,chat:{id:user,type:'private'}}}} as never);
    await msg(10,'/start');await msg(10,'/start');expect(repo.db.prepare('SELECT count(*) AS n FROM users').get()?.n).toBe(1);expect(sent).toContain('Оберіть дію:');
    expect(JSON.stringify(markups[0])).not.toContain('Налаштування');expect(JSON.stringify(markups[0])).not.toContain('Допомога');
    expect(JSON.stringify(markups[0])).toContain('Мої відстеження');
    await msg(99,'/start','group');expect(repo.userId(99)).toBeUndefined();
    clock.value=new Date('2026-11-02T20:59:59Z');await msg(10,'📅 Відстежувати період');expect(sent.at(-1)).toContain('наприклад 02.11.2026');
    clock.value=new Date('2026-11-02T21:00:00Z');await msg(10,'📅 Відстежувати період');expect(sent.at(-1)).toContain('наприклад 03.11.2026');
    clock.value=new Date('2026-11-02T09:00:00Z');await msg(10,'/cancel');await msg(10,'09.11.2026');expect(repo.list().length).toBe(0);
    await msg(10,'📅 Відстежувати період');await msg(10,'09.11.2026');await msg(10,'18:00-24:00');await callback(10,'create');
    const tracking=repo.list()[0];expect(tracking.status).toBe('WAITING_FOR_DATE');expect(tracking.urgent).toBe(0);
    repo.enqueue(tracking.id,'CHANGE','pending','test',now().valueOf());
    const delivery=repo.pending(now().valueOf())[0];repo.claim(delivery.id);repo.failure(delivery.id,0,now().valueOf(),true);
    await msg(10,'📋 Мої відстеження');expect(sent.some(s=>s.includes('непідтверджених повідомлень: 1'))).toBe(true);
    expect(markups.some(m=>JSON.stringify(m)?.includes('retry_alerts'))).toBe(true);
    await callback(10,'retry_alerts');expect(repo.uncertainCount(tracking.user_id)).toBe(0);
    await callback(10,'create');expect(repo.list()).toHaveLength(1);
    await msg(20,'/start');await callback(20,`yes:${tracking.id}`);expect(repo.get(tracking.id)).toBeDefined();
    await callback(10,`u:${tracking.id}`);expect(repo.get(tracking.id)?.urgent).toBe(1);
    await callback(10,`yes:${tracking.id}`);expect(repo.get(tracking.id)).toBeUndefined();
    expect(sent.every(text=>!/відстеження\s*#\d+/iu.test(text))).toBe(true);repo.close();
  });

  it('очищає протерміновані drafts після TTL (30 хв)',async()=>{
    const {repo,logger,now,clock}=setup();
    const bot=new Bot('123:fake',{botInfo:{id:123,is_bot:true,first_name:'Test',username:'test_bot',can_join_groups:true,can_read_all_group_messages:false,supports_inline_queries:false,can_connect_to_business:false,has_main_web_app:false,has_topics_enabled:false,allows_users_to_create_topics:false,can_manage_bots:false,supports_join_request_queries:false}});
    const sent:string[]=[];
    bot.api.config.use(async (_prev,method,payload)=>{
      if(method==='sendMessage') {const p=payload as {chat_id:number;text:string};sent.push(p.text);return {ok:true,result:{message_id:sent.length,date:0,chat:{id:p.chat_id,type:'private'},text:p.text}} as never;}
      return {ok:true,result:true} as never;
    });
    const monitor=new SharedMonitor(repo,logger,cfg,new AbortController().signal,vi.fn() as unknown as typeof fetchDate,now);
    const notifications=new Notifications(repo,bot.api,logger,()=>now().valueOf());
    makeBot(bot,repo,logger,monitor,notifications,false,now,()=>{});
    let update=0;
    const msg=async(user:number,text:string)=>bot.handleUpdate({update_id:++update,message:{message_id:update,date:0,chat:{id:user,type:'private'},from:{id:user,is_bot:false,first_name:'User'},text,entities:text.startsWith('/')?[{type:'bot_command',offset:0,length:text.length}]:[]}} as never);
    const callback=async(user:number,data:string)=>bot.handleUpdate({update_id:++update,callback_query:{id:String(update),from:{id:user,is_bot:false,first_name:'User'},chat_instance:'test',data,message:{message_id:1,date:0,chat:{id:user,type:'private'}}}} as never);

    // Expire DATE draft after TTL -> text message falls back to menu
    await msg(10,'📅 Відстежувати період');
    clock.value=new Date(clock.value.valueOf()+DRAFT_TTL_MS);
    await msg(10,'09.11.2026');
    expect(sent.at(-1)).toBe('Оберіть дію:');

    // Expire CONFIRM draft after TTL -> create callback reports expired confirmation
    await msg(10,'📅 Відстежувати період');
    await msg(10,'09.11.2026');
    await msg(10,'18:00-24:00');
    clock.value=new Date(clock.value.valueOf()+DRAFT_TTL_MS+1000);
    await callback(10,'create');
    expect(sent.at(-1)).toContain('Підтвердження застаріло');
    expect(repo.list()).toHaveLength(0);
    repo.close();
  });

  it('показує Sandbox-примітку на /start лише коли isReal=false',async()=>{
    const {repo,logger,now}=setup();
    const makeTestBot=(isRealFlag:boolean)=>{
      const bot=new Bot('123:fake',{botInfo:{id:123,is_bot:true,first_name:'Test',username:'test_bot',can_join_groups:true,can_read_all_group_messages:false,supports_inline_queries:false,can_connect_to_business:false,has_main_web_app:false,has_topics_enabled:false,allows_users_to_create_topics:false,can_manage_bots:false,supports_join_request_queries:false}});
      const sent:string[]=[];
      bot.api.config.use(async (_prev,method,payload)=>{
        if(method==='sendMessage') {const p=payload as {chat_id:number;text:string};sent.push(p.text);return {ok:true,result:{message_id:sent.length,date:0,chat:{id:p.chat_id,type:'private'},text:p.text}} as never;}
        return {ok:true,result:true} as never;
      });
      const monitor=new SharedMonitor(repo,logger,cfg,new AbortController().signal,vi.fn() as unknown as typeof fetchDate,now);
      const notifications=new Notifications(repo,bot.api,logger,()=>now().valueOf());
      makeBot(bot,repo,logger,monitor,notifications,false,now,()=>{},{isReal:isRealFlag});
      return {bot,sent};
    };
    try {
      const sandbox=makeTestBot(false);
      await sandbox.bot.handleUpdate({update_id:1,message:{message_id:1,date:0,chat:{id:10,type:'private'},from:{id:10,is_bot:false,first_name:'User'},text:'/start',entities:[{type:'bot_command',offset:0,length:6}]}} as never);
      expect(sandbox.sent[0]).toContain('Демо-режим (Sandbox)');
      expect(sandbox.sent[0]).toContain('Оберіть дію:');

      const real=makeTestBot(true);
      await real.bot.handleUpdate({update_id:2,message:{message_id:2,date:0,chat:{id:10,type:'private'},from:{id:10,is_bot:false,first_name:'User'},text:'/start',entities:[{type:'bot_command',offset:0,length:6}]}} as never);
      expect(real.sent[0]).toBe('Оберіть дію:');
    } finally {repo.close();}
  });
});
