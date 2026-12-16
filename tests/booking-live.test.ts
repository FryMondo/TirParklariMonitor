import {it,expect} from 'vitest';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {Attempt,candidate,fillLive,observe,validate} from '../src/booking/live.js';
import {parseResponse} from '../src/model.js';
import type {Result} from '../src/request-coordinator.js';
const date='2026-11-04', now=new Date('2026-11-02T10:00Z');
const job={date,start:'15:00',end:'24:00',tractor:'TEST',trailer:'',loaded:true,document:'1',mrn:'TEST',category:'5',nationality:'2',country:'UA',phone:'+380671234567'};
const data=parseResponse(JSON.parse(readFileSync(new URL('./fixtures/2026-11-04.json',import.meta.url),'utf8')),date);
const normal={phase:'normal',total:4,steps:0} as const;
it('validates country, mandatory MRN, catalogue and 24:00',()=>{
  expect(validate(job).phone).toBe('671234567');
  for(const change of [{country:'DE'},{document:'9'},{mrn:''},{category:'11'},{date:'invalid'},{end:'00:00'}])expect(()=>validate({...job,...change})).toThrow();
});
it('requires a current normal coordinator result and chooses the earliest suitable slot',()=>{
  const r:Result={data,state:'fresh',recovery:normal};
  const eligible=data.dilimler.filter(s=>s.acik && !s.kapali && s.kalan>0 && s.baslangic>='15:00');
  expect(candidate(job,r,now)).toEqual(eligible[0]);
  for(const invalid of [{state:'stale'},{restored:true},{state:'partial'},{recovery:{...normal,phase:'probe'}}] as const)expect(candidate(job,{...r,...invalid},now)).toBeUndefined();
});
it.each(['PREPARING_FORM','AWAITING_CONFIRMATION','HOLD_ACTIVE','VERIFYING_OTP','UNKNOWN'] as const)('persists exclusive attempt across restart at %s',state=>{
  const dir=mkdtempSync(join(tmpdir(),'live-lock-')),path=join(dir,'state.db');let db=new DatabaseSync(path);
  try{let attempt=new Attempt(db);attempt.begin(date,'15:00–15:30');if(state!=='PREPARING_FORM')attempt.state(state);db.close();
    db=new DatabaseSync(path);attempt=new Attempt(db);expect(attempt.current?.state).toBe(state);expect(()=>attempt.begin(date,'15:30–16:00')).toThrow();
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
it('fills only the selected slot, leaves submission manual and reads hold, expiry and explicit confirmation',async()=>{
  const browser=await chromium.launch();
  try{
    const page=await browser.newPage();
    const html=readFileSync(new URL('./fixtures/booking-form.html',import.meta.url),'utf8')
      .replace('>T1<',' data-mrn="1">Транзитна декларація (T1)<').replace('>UA<','>UA +380<');
    await page.setContent(html+'<input type="checkbox" id="kanalWhatsApp"><div hidden id="viewOtp"><input id="inKod"><div id="otpKalan"></div><div hidden id="otpHata"></div></div><p id="formUst"></p><div hidden id="viewDone"><h2 id="onayBaslik">Ваш запис підтверджено</h2></div>');
    await page.locator('#inCountry option').evaluate(el=>el.textContent='UA +380');
    const posts:string[]=[];page.on('request',r=>{if(r.method()==='POST')posts.push(r.method());});
    const slot=data.dilimler.find(s=>s.baslangic==='15:00')!;
    expect(await fillLive(page,validate(job),slot)).toBe('READY');
    expect(posts).toEqual([]);expect((await observe(page)).state).toBe('WAIT');
    await page.evaluate(()=>{document.querySelector<HTMLElement>('#viewOtp')!.hidden=false;document.querySelector('#otpKalan')!.textContent='Обраний час закріплено за вами. Залишилось: 03:19';});
    expect(await observe(page)).toMatchObject({state:'HOLD_ACTIVE',remaining:'03:19',error:false});
    await page.locator('#otpHata').evaluate(el=>{el.removeAttribute('hidden');el.textContent='Невірний код';});
    expect(await observe(page)).toMatchObject({state:'HOLD_ACTIVE',error:true});
    await page.locator('#formUst').evaluate(el=>el.textContent='Час вийшов.');
    expect((await observe(page)).state).toBe('EXPIRED');
    await page.locator('#viewDone').evaluate(el=>el.removeAttribute('hidden'));
    expect((await observe(page)).state).toBe('BOOKED');
  }finally{await browser.close();}
},20000);

import {vi} from 'vitest';
import {main} from '../src/booking/live-cli.js';
import {fallbackDates} from '../src/core.js';
import {EventEmitter} from 'node:events';
import type {Interface} from 'node:readline/promises';

it.each(['BOOKED','EXPIRED','UNKNOWN','429','CHALLENGE'] as const)('single live task ends in %s with intercepted requests only',async outcome=>{
  const dir=mkdtempSync(join(tmpdir(),'live-flow-')),day=fallbackDates(4,[])[1];
  const answers=[day,'15:00','24:00','TEST','ні','так','1','TEST','5','2','UA',job.phone,'так',''];
  const terminal=()=>Object.assign(new EventEmitter(),{question:async()=>answers.shift()??'',close(){} }) as unknown as Interface;
  const api=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>new Response(JSON.stringify({...data,gun:day}),{headers:{'content-type':'application/json'}}));
  const browser=await chromium.launch();
  const slot=candidate({...job,date:day},{data:{...data,gun:day},state:'fresh',recovery:normal},new Date())!;
  const html=readFileSync(new URL('./fixtures/booking-form.html',import.meta.url),'utf8').split('<script>')[0]
    .replaceAll(date,day).replace('data-dakika="900"','data-dakika="'+slot.baslangicDakika+'"').replaceAll('15:00–15:30',slot.baslangic+'–'+slot.bitis)
    .replace('>T1<',' data-mrn="1">Транзитна декларація (T1)<').replace('<dialog','<input id="kanalWhatsApp" type="radio"><dialog')
    .replace('<button type="button" id="btnKapiEvet"','<input id="inKapiOnay" type="checkbox"><button type="button" id="btnKapiEvet"');
  const script=`<section id="viewOtp" hidden><input id="inKod"><p id="otpKalan">Обраний час закріплено за вами. Залишилось: 03:19</p><p id="otpHata" hidden>Неправильний код</p><button id="btnDogrula">OK</button></section><p id="formUst"></p><section id="viewDone" hidden><h2 id="onayBaslik">Ваш запис підтверджено</h2><p id="onayOzet"></p></section><script>
    const tab=document.querySelector('[data-gun]'),slot=document.querySelector('.slot');
    tab.onclick=()=>{tab.setAttribute('aria-selected','true');slotIzgara.dataset.anahtar=tab.dataset.gun+'|30';};
    slot.onclick=()=>slot.setAttribute('aria-pressed','true');
    randevuForm.onsubmit=e=>{e.preventDefault();kapiOnay.showModal();};
    btnKapiEvet.onclick=async()=>{await fetch('?handler=Baslat',{method:'POST'});kapiOnay.close();viewOtp.hidden=false;};
    btnDogrula.onclick=async()=>{await fetch('?handler=Dogrula',{method:'POST'});if(otpHata.hidden){otpHata.hidden=false;}else{viewOtp.hidden=true;viewDone.hidden=false;}};
    </script>`;
  const newContext=browser.newContext.bind(browser);
  const posts:string[]=[];
  vi.spyOn(browser,'newContext').mockImplementation(async opts=>{
    const ctx=await newContext(opts);
    await ctx.route('**/*',async r=>{
      const req=r.request();
      if(req.method()==='POST')posts.push(new URL(req.url()).searchParams.get('handler')!);
      await r.fulfill(req.method()==='POST'?{status:outcome==='429'?429:200,body:'{}',headers:{'retry-after':'600'}}:{status:200,contentType:'text/html',body:html+script});
    });
    return ctx;
  });
  let driver:Promise<void>=Promise.resolve();
  const print=vi.spyOn(console,'log').mockImplementation((msg:unknown)=>{
    if(typeof msg!=='string')return;
    if(msg.startsWith('AWAITING_CONFIRMATION'))driver=(async()=>{
      const page=browser.contexts()[0].pages()[0];expect(posts).toEqual([]);
      if(outcome==='CHALLENGE'){await page.evaluate(()=>{const error=document.createElement('p');error.id='formHata';error.textContent='Помилка Turnstile';document.body.append(error);});return;}
      await page.click('#btnGonder');await page.check('#inKapiOnay');await page.click('#btnKapiEvet');
    })();
    if(msg.startsWith('HOLD_ACTIVE'))driver=driver.then(async()=>{
      const page=browser.contexts()[0].pages()[0];
      if(outcome==='UNKNOWN'){await page.close();return;}
      if(outcome==='EXPIRED'){await page.locator('#formUst').evaluate(el=>el.textContent='Час вийшов.');return;}
      await page.click('#btnDogrula');
    });
    if(msg.startsWith('Перевірте помилку коду'))driver=driver.then(()=>browser.contexts()[0].pages()[0].click('#btnDogrula'));
  });
  try{
    const run=main(dir,async()=>browser,terminal);
    if(outcome==='UNKNOWN'||outcome==='429'||outcome==='CHALLENGE')await expect(run).rejects.toThrow();else await run;
    await driver;
    expect(api).toHaveBeenCalledTimes(1);
    expect(posts.filter(p=>p==='Baslat')).toHaveLength(outcome==='CHALLENGE'?0:1);
    if(outcome==='CHALLENGE')expect(print).toHaveBeenCalledWith(expect.stringContaining('CHALLENGE_FAILED'));
    const db=new DatabaseSync(join(dir,'data','request-state.db'));
    try{
      expect(new Attempt(db).current?.state).toBe(outcome==='429'||outcome==='CHALLENGE'?'UNKNOWN':outcome);
      if(outcome==='429')expect(db.prepare('SELECT value FROM tir_pause').get()?.value).toContain('rate_limit');
    }finally{db.close();}
  }finally{print.mockRestore();api.mockRestore();await browser.close();rmSync(dir,{recursive:true,force:true});}
},20000);

it.each(['recover','ctrl_c','stopped','future','declined'] as const)('explains Live waiting and exit (%s)',async mode=>{
  const dir=mkdtempSync(join(tmpdir(),'live-progress-')), start=Date.parse('2026-11-27T23:16:04Z');
  vi.useFakeTimers({now:start});
  vi.stubEnv('PERIOD_POLL_INTERVAL_SECONDS','10');
  const {openRequestState}=await import('../src/request-state.js');
  const store=openRequestState(join(dir,'data'));
  if(['recover','stopped','ctrl_c'].includes(mode)){
    store.save({reason:'rate_limit',until:start+45000,last429:start-300000,strikes:1,successes:mode==='ctrl_c'?0:1,stopped:mode==='stopped'});
  }
  store.close();
  const day=mode==='future'?'2026-12-04':'2026-12-01';
  const answers=[day,'15:00','24:00','TEST','ні','так','1','TEST','5','2','UA',job.phone,mode==='declined'?'ні':'так'];
  const tty=Object.assign(new EventEmitter(),{question:async()=>answers.shift()??'',close(){} });
  const api=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>new Response(JSON.stringify({...data,gun:day}),{headers:{'content-type':'application/json'}}));
  const print=vi.spyOn(console,'log').mockImplementation(()=>{});
  const launch=vi.fn(async()=>{throw Error('fixture: ready to launch');});
  const wait=(ms:number,signal:AbortSignal)=>new Promise<void>((resolve,reject)=>{
    const abort=()=>{clearTimeout(timer);reject(signal.reason);};
    const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},ms);
    signal.addEventListener('abort',abort,{once:true});
  });
  try{
    const running=main(dir,launch,()=>tty as unknown as Interface,wait).catch(e=>e);
    const tick=()=>vi.advanceTimersByTimeAsync(0);
    await tick();
    if(mode==='recover'){
      await vi.advanceTimersByTimeAsync(160000);
      expect(await running).toMatchObject({message:'fixture: ready to launch'});
      expect(launch).toHaveBeenCalledTimes(1);
      expect(api).toHaveBeenCalledTimes(3);
    }else{
      if(mode==='ctrl_c'||mode==='future')tty.emit('SIGINT');
      expect(await running).toBeUndefined();
      expect(launch).not.toHaveBeenCalled();expect(api).not.toHaveBeenCalled();
    }
    const log=readFileSync(join(dir,'logs','monitor.log'),'utf8');
    if(mode==='recover'){
      expect(log).toMatch(/RECOVERING .*1\/4/);
      expect(log).toMatch(/RECOVERING .*3\/4/);
      expect(log).toMatch(/available=[1-9]\d* matching=[1-9]\d* state=fresh phase=probe reason=recovery_in_progress/);
      expect(log).toMatch(/phase=normal reason=accepted/);
      expect(log).toContain('PREPARING_FORM');
      expect(log).not.toContain('tir deferred');
    }else if(mode==='stopped'){
      expect(log).toContain('MONITORING_SUSPENDED');
      expect(log).toContain('WAIT_ENDED reason=monitoring_suspended');
      const reopened=openRequestState(join(dir,'data'));
      try{expect(reopened.load()?.stopped).toBe(true);}finally{reopened.close();}
    }else if(mode==='declined'){
      expect(log).toContain('WAIT_ENDED reason=search_declined');
    }else{
      expect(log).toContain(mode==='ctrl_c'?'WAITING_FOR_COOLDOWN':'WAITING_FOR_DATE');
      expect(log).toContain('WAIT_ENDED reason=ctrl_c');
    }
  }finally{print.mockRestore();api.mockRestore();vi.useRealTimers();vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});}
},20000);
