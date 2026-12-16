import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchDate, HttpError, retryAfter } from '../src/http.js';
import { contradictoryTotals, missingCoverage, parseResponse } from '../src/model.js';
import { pollConfig } from '../src/poll-config.js';
import { RequestCoordinator } from '../src/request-coordinator.js';
import { openRequestState } from '../src/request-state.js';

const date = '2026-11-04';
const nextDate = '2026-11-05';
const otherDate = '2026-11-06';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/2026-11-04.json',import.meta.url),'utf8'));
const data = (gun: string) => parseResponse({...fixture,gun},gun);
const signal = new AbortController().signal;
const start = Date.parse('2026-11-02T09:00:00Z');
afterEach(()=>vi.useRealTimers());

it('встановлює консервативні значення і перевіряє старі конфігурації',()=>{
  expect(pollConfig({})).toEqual({interval:60000,periodInterval:10000,timeout:10000,delay:1000});
  expect(pollConfig({POLL_INTERVAL_SECONDS:'60',PERIOD_POLL_INTERVAL_SECONDS:'1',REQUEST_DELAY_MS:'0'}))
    .toMatchObject({interval:60000,periodInterval:1000,delay:1000});
  for (const value of ['0','-1','x','','1.5','Infinity']) {
    expect(()=>pollConfig({POLL_INTERVAL_SECONDS:value})).toThrow('POLL_INTERVAL_SECONDS');
    expect(()=>pollConfig({PERIOD_POLL_INTERVAL_SECONDS:value})).toThrow('PERIOD_POLL_INTERVAL_SECONDS');
  }
  expect(()=>pollConfig({REQUEST_DELAY_MS:'-5'})).toThrow('REQUEST_DELAY_MS');
});

it.each(['manual','once'] as const)('для %s розносить GET і припиняє пакет після HTTP 429',async reason=>{
  let now=start;
  const wait=vi.fn(async(ms:number)=>{now+=ms;});
  const client=vi.fn(async (day:string)=>{
    if(day===otherDate) throw new HttpError('HTTP 429',429);
    return data(day);
  });
  const requests=new RequestCoordinator({timeout:1000,delay:30000,signal,client,now:()=>now,wait});
  const results=await Promise.all([date,nextDate,otherDate,'2026-11-07'].map(day=>requests.request(day,60000,reason)));
  expect(wait.mock.calls).toEqual([[30000,signal],[30000,signal]]);
  expect(client.mock.calls.map(([day])=>day)).toEqual([date,nextDate,otherDate]);
  expect(results[3]).toMatchObject({state:'rate_limited',nextAt:start+360000});
});

it('розносить background → manual → background → manual і повертає кеш без таймера',async()=>{
  let now=start;
  const calls:number[]=[];
  const client=vi.fn(async(day:string)=>{calls.push(now-start);return data(day);});
  const wait=vi.fn(async(ms:number)=>{now+=ms;});
  const requests=new RequestCoordinator({timeout:10000,delay:1000,signal,client,now:()=>now,wait});
  const first=requests.request(date,60000,'background');
  expect(requests.request(date,60000,'manual')).toBe(first);
  await Promise.all([first,requests.request(nextDate,60000,'manual'),requests.request(otherDate,60000,'background'),requests.request('2026-11-07',60000,'manual'),requests.request('2026-11-08',60000,'manual')]);
  expect(calls).toEqual([0,1000,2000,3000,4000]);
  expect(await requests.request('2026-11-08',60000,'manual')).toMatchObject({state:'fresh'});
  expect(wait).toHaveBeenCalledTimes(4);
  expect(client).toHaveBeenCalledTimes(5);
});

it('об’єднує одночасні запити, серіалізує різні дати й повтори та використовує свіжий кеш',async()=>{
  vi.useFakeTimers({now:start});
  const calls: [string,number][]=[];
  let active=0, maxActive=0, failed=false;
  const client=vi.fn(async (day:string)=>{
    calls.push([day,Date.now()-start]);
    maxActive=Math.max(maxActive,++active);
    await new Promise(resolve=>setTimeout(resolve,100));
    active--;
    if (day===nextDate && !failed) {failed=true;throw new HttpError('HTTP 503',503,0,true);}
    return data(day);
  });
  const requests=new RequestCoordinator({timeout:1000,delay:10000,signal,client,wait:ms=>new Promise(resolve=>setTimeout(resolve,ms))});
  const batch=Promise.all([
    requests.request(date,300000,'background'),
    requests.request(date,300000,'manual'),
    requests.request(nextDate,300000,'background'),
  ]);
  await vi.advanceTimersByTimeAsync(10100);
  await batch;
  expect(calls).toEqual([[date,0],[nextDate,10000]]);
  expect(maxActive).toBe(1);
  expect((await requests.request(date,300000,'manual')).state).toBe('fresh');
  expect((await requests.request(nextDate,300000,'manual')).state).toBe('missing');
  await vi.advanceTimersByTimeAsync(30000);
  const retry=requests.request(nextDate,300000,'background');
  await vi.advanceTimersByTimeAsync(100);await retry;
  expect(calls.at(-1)).toEqual([nextDate,40100]);
  expect(requests.stats).toEqual({requests:3,successes:2,limited:0,errors:1,cacheHits:1,deduplicated:1});
});

it('зберігає 429 між запусками, подвоює паузу і пропускає один запит на кожному кроці відновлення',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'tir-pause-'));
  let now=start, count=0;
  const client=vi.fn(async (day:string)=>{
    if (++count<=2) throw new HttpError('HTTP 429',429,count===1?420000:0);
    return data(day);
  });
  let store=openRequestState(dir);
  const make=()=>new RequestCoordinator({timeout:1000,delay:10000,signal,client,store,now:()=>now,wait:async ms=>{now+=ms;}});
  try {
    expect(()=>openRequestState(dir)).toThrow('вже працює збирач');
    let requests=make();
    const batch=()=>Promise.all([date,nextDate,otherDate].map(day=>requests.request(day,300000,'background')));
    expect((await batch()).map(x=>x.state)).toEqual(['rate_limited','rate_limited','rate_limited']);
    expect(count).toBe(1);
    expect(store.load()).toMatchObject({reason:'rate_limit',last429:start,strikes:1,until:start+420000});
    store.close();
    store=openRequestState(dir);requests=make();
    now=start+419999;
    expect((await requests.request(nextDate,300000,'manual')).state).toBe('rate_limited');
    expect(count).toBe(1);
    now++;
    await batch();
    expect(count).toBe(2);
    expect(store.load()).toMatchObject({strikes:2,until:now+600000});
    now+=600000;
    await batch();
    expect(count).toBe(3);
    expect(store.load()).toMatchObject({successes:1,until:now+120000});
    await batch();expect(count).toBe(3);
    store.close();
    store=openRequestState(dir);requests=make();
    expect(requests.snapshot(nextDate,300000).recovery).toMatchObject({phase:'probe',steps:1,total:4,nextAt:now+120000});
    await batch();expect(count).toBe(3);
    now+=120000;await batch();expect(count).toBe(4);
    expect(store.load()).toMatchObject({successes:2,until:now+60000});
    now+=60000;await batch();expect(count).toBe(5);
    expect(store.load()).toMatchObject({successes:3,until:now+30000});
    now+=300000;await batch();
    expect(store.load()).toBeUndefined();
    expect(requests.snapshot(date,300000).recovery?.phase).toBe('normal');
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

it('мігрує старе сховище, зберігає знімок і помилку окремо та відновлює дедлайни під час cooldown',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'tir-snapshots-'));
  const path=join(dir,'request-state.db');
  const legacy=new DatabaseSync(path);
  const pause={reason:'rate_limit',until:start,last429:start-300000,strikes:1,successes:0};
  legacy.exec('CREATE TABLE tir_pause (id INTEGER PRIMARY KEY CHECK (id=1), value TEXT NOT NULL)');
  legacy.prepare('INSERT INTO tir_pause VALUES(1,?)').run(JSON.stringify(pause));
  legacy.close();
  let now=start;
  let store=openRequestState(dir);
  const client=vi.fn(async(day:string)=>{
    if (now>start) throw new HttpError('HTTP 429',429,750000);
    return data(day);
  });
  const make=()=>new RequestCoordinator({signal,timeout:10000,delay:1000,store,client,now:()=>now});
  try {
    expect(store.load()).toEqual(pause);
    let requests=make();
    expect((await requests.request(date,60000,'background')).receivedAt).toBe(start);
    now+=120000;
    await requests.request(date,60000,'background');
    expect(store.load()).toMatchObject({until:now+750000,strikes:2});
    store.close();store=openRequestState(dir);requests=make();
    expect(await requests.request(date,60000,'manual')).toMatchObject({
      state:'rate_limited', restored:true, receivedAt:start, attemptedAt:now, httpStatus:429,
      data:{gun:date}, recovery:{phase:'cooldown',nextAt:now+750000},
    });
    expect(client).toHaveBeenCalledTimes(2);
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

it('ігнорує пошкоджений або несумісний знімок, зберігає backoff і чистить дати на турецькій півночі',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'tir-bad-snapshot-'));
  const midnight=Date.parse('2026-11-04T21:00:00Z');
  let now=midnight-120000;
  const client=vi.fn(async(day:string)=>{
    if (now===midnight-40000 && day===nextDate) throw new HttpError('HTTP 503',503,90000,true);
    return data(day);
  });
  let store=openRequestState(dir);
  const make=()=>new RequestCoordinator({signal,timeout:10000,delay:0,store,client,now:()=>now});
  try {
    let requests=make();
    for (const day of [date,nextDate,otherDate]) await requests.request(day,60000,'background');
    now=midnight-40000;
    await requests.request(nextDate,60000,'background');
    store.close();
    const db=new DatabaseSync(join(dir,'request-state.db'));
    const update=db.prepare('UPDATE availability_snapshots SET snapshot=? WHERE date=?');
    update.run('{',nextDate);update.run('{"version":2}',otherDate);db.close();
    store=openRequestState(dir);requests=make();
    expect(requests.snapshot(date,60000)).toMatchObject({state:'stale',receivedAt:midnight-120000});
    expect(requests.snapshot(otherDate,60000).data).toBeUndefined();
    now=midnight;
    requests.keepDates([nextDate,otherDate]);
    expect(store.journal!.load(nextDate).dates.map(row=>row.date)).toEqual([nextDate,otherDate]);
    expect(await requests.request(nextDate,60000,'manual')).toMatchObject({state:'missing',nextAt:midnight+50000,httpStatus:503});
    expect(client).toHaveBeenCalledTimes(4);
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

it.each([false,true])('SQLite fail-closed при невдалому записі паузи (оновлення=%s)',async update=>{
  const dir=mkdtempSync(join(tmpdir(),'tir-failed-write-'));
  let store=openRequestState(dir);
  const log=vi.fn();
  const client=vi.fn(async(day:string)=>{
    if (!update) throw new HttpError('HTTP 429',429,720000);
    return data(day);
  });
  const make=()=>new RequestCoordinator({signal,timeout:10000,delay:0,store,client,log,now:()=>start});
  try {
    if (update) store.save({reason:'rate_limit',until:start,last429:start-300000,strikes:1,successes:0});
    const sqlite=new DatabaseSync(join(dir,'request-state.db'));
    sqlite.exec(`CREATE TRIGGER fail_pause BEFORE INSERT ON tir_pause BEGIN SELECT RAISE(FAIL,'mock write failure'); END;`);
    sqlite.close();
    const requests=make();
    const batch=await Promise.allSettled([requests.request(date,60000,'background'),requests.request(nextDate,60000,'manual')]);
    expect(batch[0]).toMatchObject({status:'rejected',reason:{message:expect.stringContaining('HTTP-запити заблоковано')}});
    expect(batch[1]).toMatchObject({status:'fulfilled',value:{recovery:{phase:'blocked'}}});
    expect(log).toHaveBeenCalledWith(expect.stringContaining('critical storage_write_failed operation=pause'));
    expect(client).toHaveBeenCalledTimes(1);
    store.close();store=openRequestState(dir);
    if (update) expect(store.load()).toMatchObject({successes:0,until:start});
    expect(make).toThrow('попередній GET залишився без збереженого результату');
    expect(client).toHaveBeenCalledTimes(1);
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

it('не стирає останню успішну відповідь при збої й обчислює свіжість окремо для дат',async()=>{
  let now=start, fail=false;
  const requests=new RequestCoordinator({timeout:1000,delay:0,signal,now:()=>now,client:async day=>{
    if (fail && day===date) throw new HttpError('HTTP 503',503,0,true);
    return data(day);
  }});
  const original=await requests.request(date,300000,'manual');
  now+=100000; await requests.request(nextDate,300000,'manual');
  now+=200000;fail=true;
  expect(await requests.request(date,300000,'manual')).toMatchObject({
    state:'stale',data:original.data,receivedAt:start,attemptedAt:now,httpStatus:503,kind:'server',
  });
  expect((await requests.request(nextDate,300000,'manual')).state).toBe('fresh');
});

it('зберігає фактичний HTTP-статус і розрізняє помилки тіла відповіді',async()=>{
  const cases=[['text/html','<html></html>','html'],['application/json','{','json'],['application/json','{}','validation']];
  for(const [type,body,kind] of cases) {
    await expect(fetchDate(date,1000,signal,async()=>new Response(body,{headers:{'content-type':type}})))
      .rejects.toMatchObject({status:200,kind});
  }
  expect(retryAfter('120',start)).toBe(120000);
  expect(retryAfter(new Date(start+600000).toUTCString(),start)).toBe(600000);
  expect(retryAfter('2027',start)).toBe(2027000);
  for(const header of [null,'-1','1.5','згодом','2026-11-27']) expect(retryAfter(header,start)).toBe(0);
});

it('класифікує статуси та транспортні помилки без вигаданого HTTP-коду',async()=>{
  for (const [status,kind] of [[401,'unauthorized'],[403,'forbidden'],[503,'server']] as const) {
    await expect(fetchDate(date,1000,signal,async()=>new Response(null,{status}))).rejects.toMatchObject({status,kind});
  }
  await expect(fetchDate(date,1000,signal,async()=>{throw new DOMException('test timeout','TimeoutError');}))
    .rejects.toMatchObject({status:0,kind:'timeout',temporary:true});
  await expect(fetchDate(date,1000,signal,async()=>{throw new TypeError('test network failure');}))
    .rejects.toMatchObject({status:0,kind:'network',temporary:true});
  await expect(fetchDate(date,1000,signal,async()=>{
    throw new TypeError('test TLS failure',{cause:{code:'UNABLE_TO_VERIFY_LEAF_SIGNATURE'}});
  })).rejects.toMatchObject({status:0,kind:'tls',temporary:false});
});

it('розрізняє повну відповідь, пропущені інтервали, порожню відповідь і суперечливу суму',()=>{
  const full=data(date);
  expect(missingCoverage(full)).toBe(false);
  const partial={...full,dilimler:full.dilimler.slice(1)};
  expect(missingCoverage(partial)).toBe(true);
  expect(missingCoverage(partial,start=>start>=30)).toBe(false);
  expect(missingCoverage({...full,dilimler:[]})).toBe(true);
  expect(contradictoryTotals({...full,gunAlinabilir:0})).toBe(true);
  expect(contradictoryTotals(full)).toBe(false);
});
