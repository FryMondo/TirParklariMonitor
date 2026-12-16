import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import { stdin,stdout } from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import {spawnSync} from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { openRequestState } from '../src/request-state.js';
import { RequestCoordinator,type Result } from '../src/request-coordinator.js';
import { retryAfter } from '../src/http.js';
import { pollConfig } from '../src/poll-config.js';
import { fallbackDates,istanbulDate } from '../src/core.js';
import { validateTiming } from '../src/booking/job.js';
import { options } from '../src/booking/live-options.js';
import { Attempt,evaluateCandidate,fillLive,observe,validate,type LiveJob } from '../src/booking/live.js';
import { dateRange,RangeSchedule,challengeFailure } from '../src/booking/diagnostics.js';
import { metric,localSignal,notice } from '../src/metrics.js';
import { turnstileState } from '../src/booking/browser.js';
import { siteUrl,stillSelected } from '../src/booking/browser.js';
import { Logger } from '../src/logger.js';

export async function main(dir='.', launch=()=>chromium.launch({headless:false}), terminal=()=>createInterface({input:stdin,output:stdout}), wait:(ms:number,signal:AbortSignal)=>Promise<void>=(ms,signal)=>sleep(ms,undefined,{signal})){
  const storage=openRequestState(join(dir,'data')), rl=terminal();
  const control=new AbortController(), signal=control.signal;
  const interrupt=()=>control.abort('ctrl_c');
  const terminate=()=>control.abort('sigterm');
  rl.on('SIGINT',interrupt);process.once('SIGINT',interrupt);process.once('SIGTERM',terminate);
  const ask=async(q:string)=>(await rl.question(q+' ',{signal})).trim();
  const yes=async(q:string)=>(await ask(q+' [так/ні]')).toLowerCase()==='так';
  async function required(q:string){let value='';while(!value)value=await ask(q);return value;}
  async function choose(key:keyof typeof options,label:string,defaultValue:string){
    console.log(label,options[key].map(item=>item.value+' = '+item.label).join(', '));
    for(;;){const value=await ask('Значення ['+defaultValue+']')||defaultValue;if(options[key].some(o=>o.value===value))return value;}
  }
  let db:DatabaseSync|undefined,browser:Browser|undefined,attempt:Attempt|undefined,started=false;
  const logger=new Logger(30,join(dir,'logs'));
  const report=(s:string)=>{console.log(s);logger.write('monitor','booking:live '+s);};
  let endReason='error', lastStatus='', lastSuccess:number|undefined;
  const displayTime=new Intl.DateTimeFormat('uk-UA',{timeZone:'Europe/Istanbul',dateStyle:'short',timeStyle:'medium'});
  function showStatus(state:string,detail='',key=state){
    if(lastStatus===key)return;
    lastStatus=key;
    report(state+(detail?' · '+detail:''));
  }
  function showProgress(result:Result){
    if(result.receivedAt!==undefined)lastSuccess=Math.max(lastSuccess??0,result.receivedAt);
    const last=lastSuccess===undefined?'Успішних перевірок немає.':`Остання успішна перевірка ${displayTime.format(lastSuccess)} (TR).`;
    const recovery=result.recovery!;
    if(recovery.phase==='stopped'){
      showStatus('MONITORING_SUSPENDED','Ручна зупинка після повторних HTTP 429. Після уточнення умов сервісу та завершення паузи доступна команда npm run monitoring:resume. '+last);
      endReason='monitoring_suspended';
      return true;
    }
    if(recovery.phase==='blocked'){endReason='storage_blocked';throw Error('Сховище заблоковане');}
    const next=recovery.nextAt??result.nextAt??0;
    const remaining=Math.max(0,Math.ceil((next-Date.now())/1000));
    const deadline=remaining?` Найраніше дозволено ${displayTime.format(next)} (TR), приблизно через ${remaining} с.`:'';
    if(recovery.phase==='cooldown' || recovery.phase==='probe'){
      const state=recovery.phase==='cooldown'?'WAITING_FOR_COOLDOWN':'RECOVERING';
      const reason=recovery.phase==='cooldown'?'Діє пауза координатора.':'Тривають контрольні перевірки.';
      showStatus(state,`${reason} Кроки probe ${recovery.steps}/${recovery.total}.${deadline} ${last}`,`${state}:${recovery.steps}:${remaining?next:0}`);
    }else if(remaining){
      showStatus('SEARCHING','Очікуємо наступної перевірки.'+deadline+' '+last,'search_wait:'+next);
    }else showStatus('SEARCHING','Перевіряємо доступність. '+last);
    return false;
  }
  try{
    db=new DatabaseSync(join(dir,'data','request-state.db'));attempt=new Attempt(db);
    const prior=attempt.current;
    if(prior){
      if(['BOOKED','EXPIRED','CANCELLED'].includes(String(prior.state)))attempt.clear();
      else {
        console.log('Попередня спроба має невідомий результат.',prior.date,prior.slot,'Перевірте офіційний розділ «Мої записи».');
        if(await ask('Лише після встановлення результату введіть ПЕРЕВІРЕНО для закриття цієї спроби.')==='ПЕРЕВІРЕНО')attempt.clear();
        endReason='previous_attempt_unresolved';return;
      }
    }
    const cfg=pollConfig(), requests=new RequestCoordinator({...cfg,store:storage,signal,log:s=>logger.write('monitor',s)});
    report('INITIALIZING');
    if(requests.snapshot(istanbulDate(),cfg.periodInterval).recovery?.phase==='stopped'){
      showProgress(requests.snapshot(istanbulDate(),cfg.periodInterval));return;
    }
    const log=(s:string)=>logger.write('monitor',s);
    const measure=(name:string,started:number)=>log(metric(name,performance.now()-started));
    let range:[string,string],job:LiveJob;
    for(;;){
      try {range=dateRange(await ask('Дата YYYY-MM-DD або діапазон 28.11.2026..29.11.2026'));}catch{signal.throwIfAborted();console.log('Перевірте дати.');continue;}
      const date=range[0],start=await ask('Початок HH:mm'),end=await ask('Кінець HH:mm (до 24:00)');
      const tractor=await required('Номер тягача'),trailer=await yes('Є причеп?')?await required('Номер причепа'):'';
      const loaded=await yes('Є вантаж?'),document=loaded?await choose('inBelgeTuru','Документ','1'):'';
      const mrn=loaded?await ask(document==='1'?'MRN':'MRN (якщо є)'):'';
      const category=await choose('inKategori','Категорія','5'),nationality=await choose('inUyruk','Громадянство','2');
      const country=await choose('inCountry','Країна телефону','UA'),phone=await ask('Номер телефону');
      try{job=validate({date,start,end,tractor,trailer,loaded,document,mrn,category,nationality,country,phone});validateTiming({...job,date:range[1]},new Date());break;}
      catch{console.log('Перевірте дату, діапазон, документ і номер телефону. Повторіть введення.');}
    }
    console.log('Hamzabeyli · WhatsApp',range.join(' .. '),job.start+'–'+job.end,'країна',job.country,'категорія',job.category,'документ',job.document);
    if(!await yes('Підтвердити дані і розпочати пошук?')){endReason='search_declined';return;}
    const schedule=new RangeSchedule(range,cfg.periodInterval);
    search: for(;;){
      const scheduled=performance.now();
      while(schedule.waitMs)await wait(Math.min(2147483647,schedule.waitMs),signal);
      measure('scheduler_wait_ms',scheduled);
      const now=new Date();
      try{validateTiming({...job,date:range[1]},now);}catch{endReason='date_range_expired';return;}
      const window=fallbackDates(4,[],now).filter(date=>{
        try{validateTiming({...job,date},now);return true;}catch{return false;}
      });
      const day=schedule.take(window);
      if(!day){
        showStatus('WAITING_FOR_DATE','Дата ще поза календарем TirParklari. Наступна локальна перевірка приблизно через 60 с (без GET).');await wait(60000,signal);continue;
      }
      job={...job,date:day};
      const cached=requests.snapshot(day,cfg.periodInterval);
      if(showProgress(cached))return;
      // Keep the existing scheduler grid and rotation while suppressing deferred lookups.
      const deferred=Date.now()<(cached.nextAt??0);
      const result=deferred?cached:await requests.request(day,cfg.periodInterval,'console');
      schedule.complete();
      const selecting=performance.now();
      const selection=evaluateCandidate(job,result,new Date());
      const {slot}=selection;
      const successfulLookup=!deferred && result.data && !result.restored && !result.error && result.completedAt===result.receivedAt;
      if(successfulLookup){
        log(`candidate_selection date=${day} available=${selection.available} matching=${selection.matching} state=${result.state} phase=${result.recovery?.phase} reason=${selection.reason}`);
      }
      measure('candidate_selection_ms',selecting);
      if(!slot){
        if(showProgress(result))return;
        if(result.recovery?.phase==='cooldown')schedule.complete((result.nextAt??0)-Date.now());
        continue;
      }
      const label=slot.baslangic+'–'+slot.bitis;
      localSignal(log);console.log(job.date,label,slot.kalan,'місць ·',new Date(result.receivedAt!).toLocaleString('uk-UA',{timeZone:'Europe/Istanbul'}),'(TR)',notice());
      attempt.begin(job.date,label);started=true;report('PREPARING_FORM '+job.date+' '+label+' · пошук призупинено');
      let stageStart=performance.now();
      browser=await launch();measure('browser_startup_ms',stageStart);stageStart=performance.now();
      const context=await browser.newContext({serviceWorkers:'block',acceptDownloads:false});
      measure('context_creation_ms',stageStart);
      const page=await context.newPage();page.setDefaultTimeout(12000);
      context.on('page',extra=>{if(extra!==page)void extra.close().catch(()=>{});});
      page.on('crash',()=>control.abort('browser_crash'));
      let ready=false,submitted=false,limited=false,verifyAt=0,submittedAt=0,held=false;
      let challengeFailed=false,clientSuccess=false;
      const stage=()=>held?'HOLD_ACTIVE':submitted?'SUBMISSION_PENDING':ready?'AWAITING_CONFIRMATION':'PREPARING_FORM';
      const rejectChallenge=(code:string)=>{if(!challengeFailed){const failedAt=stage();challengeFailed=true;ready=false;report('CHALLENGE_FAILED stage='+failedAt+' client=failure code='+code);}};
      page.on('console',msg=>{const code=challengeFailure(msg.location().url,msg.text());if(code)rejectChallenge(code);});
      const formUrl=siteUrl(), origin=new URL(formUrl).origin;
      await context.addInitScript(()=>{
        document.addEventListener('click',e=>{
          if(e.isTrusted && e.target instanceof Element && e.target.closest('#btnKapiEvet') && document.querySelector<HTMLInputElement>('#inKapiOnay')?.checked)
            document.documentElement.dataset.manualParkConfirmed='yes';
        },true);
      });
      await context.route('**/*',async route=>{
        const req=route.request(),url=new URL(req.url());
        if(limited || challengeFailed || signal.aborted)return route.abort();
        if(url.origin===origin && req.method()!=='GET' && req.method()!=='HEAD'){
          const form=new URL(page.url());
          if(form.origin!==origin || form.pathname!=='/randevu/al' || form.searchParams.get('park')!=='hamzabeyli')return route.abort();
          const handler=url.searchParams.get('handler');
          if(handler==='Baslat'){
            if(!ready || submitted || !await stillSelected(page,job,slot) || !await page.evaluate(()=>document.documentElement.dataset.manualParkConfirmed==='yes'))return route.abort();
            if(!ready || challengeFailed || submitted || limited || signal.aborted)return route.abort();
            submitted=true;submittedAt=Date.now();attempt!.state('SUBMISSION_PENDING');report('SUBMISSION_PENDING');
          }else if(handler==='Dogrula' || handler==='TekrarGonder'){
            if(!held)return route.abort();
            if(handler==='Dogrula'){verifyAt=Date.now();attempt!.state('VERIFYING_OTP');report('VERIFYING_OTP');}
          }else if(handler!=='Oturum')return route.abort();
        }
        await route.fallback();
      });
      page.on('response',response=>{
        const host=new URL(response.url()).hostname;
        if(host==='challenges.cloudflare.com' || (new URL(response.url()).origin===origin && response.status()>=400)){
          const ray=response.headers()['cf-ray']??'';
          log('challenge_http stage='+stage()+' status='+response.status()+' cf_ray='+(/^[a-f0-9]{12,32}(-[A-Z]{3})?$/i.test(ray)?ray:'unknown'));
        }
        if(new URL(response.url()).origin===origin && response.status()===429 && !limited){
          limited=true;
          try{requests.browserRateLimit(retryAfter(response.headers()['retry-after']??null));}
          catch{report('Критична помилка запису cooldown. Перевірте сховище перед відновленням.');control.abort('storage_blocked');}
          report('HTTP 429 · пошук та браузерні запити зупинено');
        }
      });
      page.on('requestfailed',req=>{if(submitted && req.method()==='POST' && new URL(req.url()).origin===origin)control.abort('submission_network_failure');});
      stageStart=performance.now();
      await page.goto(formUrl,{waitUntil:'domcontentloaded'});
      await page.locator('#gunSekmeleri').waitFor();
      measure('page_navigation_ms',stageStart);
      const prepared=await fillLive(page,job,slot,measure);
      if(challengeFailed || limited){
        endReason=challengeFailed?'challenge_failed':'http_429';
        throw Error(endReason);
      }
      if(prepared!=='READY'){
        report('SLOT_DISAPPEARED before_submission reason='+prepared);
        await browser.close();browser=undefined;if(challengeFailed || limited || submitted)throw Error('Результат потребує перевірки');attempt.state('CANCELLED');started=false;
        if(await yes('Дата або місце зникли до надсилання. Відновити пошук?')){report('SEARCH_RESUME user_confirmed');attempt.clear();lastStatus='';continue;}
        endReason='slot_disappeared';return;
      }
      attempt.state('AWAITING_CONFIRMATION');ready=true;
      report('AWAITING_CONFIRMATION · перевірте форму, правила і митний пункт. Надсилання підтвердіть у браузері.');
      let previous='',errorShown=false,formErrorShown=false,lastHoldEvidence=0;
      while(!signal.aborted && !page.isClosed() && !limited){
        if(challengeFailed)break;
        if(!clientSuccess && await turnstileState(page)==='RESPONSE_PRESENT'){
          clientSuccess=true;log('challenge_client stage='+stage()+' response_present=true server_result=unknown');
        }
        const challengeText=page.locator('#formHata');
        if(await challengeText.isVisible() && /(?:turnstile|cloudflare|захисн.{0,12}перевірк)/i.test(await challengeText.innerText())){
          rejectChallenge('unknown');break;
        }
        const state=await observe(page);
        if(!submitted && await page.locator('#viewForm').isVisible()){
          const chosen=page.locator(`#slotIzgara .slot[data-dakika="${slot.baslangicDakika}"]`);
          if(await chosen.count()===1 && await chosen.isDisabled() && !submitted){
            ready=false;report('SLOT_DISAPPEARED before_submission');
            await browser.close();browser=undefined;
            if(challengeFailed || limited || submitted)throw Error('Результат потребує перевірки');
            attempt.state('CANCELLED');started=false;
            if(await yes('Місце стало недоступним до надсилання. Відновити пошук?')){report('SEARCH_RESUME user_confirmed');attempt.clear();lastStatus='';continue search;}
            endReason='slot_disappeared';return;
          }
        }
        if(submitted && (state.state==='BOOKED' || state.state==='EXPIRED')){
          attempt.state(state.state);started=false;held=false;ready=false;
          report(state.state+' '+job.date+' '+label);
          if(state.state==='BOOKED'){
            const summary=await page.locator('#onayOzet').innerText();
            const number=summary.match(/номер запису\s*[:№]?\s*([\w-]+)/iu);
            if(number)console.log('Номер запису',number[1]);
            await ask('Перегляньте результат у браузері. Enter для завершення.');
          }
          endReason=state.state.toLowerCase();return;
        }
        if(submitted && state.state==='HOLD_ACTIVE'){
          lastHoldEvidence=Date.now();
          if(!held){held=true;attempt.state('HOLD_ACTIVE');report('HOLD_ACTIVE · перевірте WhatsApp на основному телефоні та введіть код у браузері.');stdout.write('\x07');}
          if(previous!==state.remaining){previous=state.remaining;console.log('Залишок утримання',previous);}
          if(state.error && !errorShown){console.log('Перевірте помилку коду в офіційній формі. Виправте код у браузері.');verifyAt=0;attempt.state('HOLD_ACTIVE');}
          errorShown=state.error;
        }
        const formError=await page.locator('#formHata').isVisible();
        if(formError && !formErrorShown)console.log('Сайт показав помилку у формі. Перевірте документ і поля в браузері. Після надсилання перевірте результат у «Мої записи».');
        formErrorShown=formError;
        if((submitted && !held && Date.now()-submittedAt>60000)||(verifyAt && Date.now()-verifyAt>60000)||(held && Date.now()-lastHoldEvidence>60000))break;
        await wait(500,signal);
      }
      endReason=challengeFailed?'challenge_failed':limited?'http_429':page.isClosed()?'browser_closed':'confirmation_timeout';
      throw Error('Результат невідомий');
    }
  }catch(error){
    if(!signal.aborted || !['ctrl_c','sigterm'].includes(signal.reason))throw error;
  }finally{
    try{
      const reason=signal.aborted?signal.reason:endReason;
      const explanations:Record<string,string>={
        ctrl_c:'Зупинено користувачем (Ctrl+C).',sigterm:'Отримано сигнал завершення процесу.',
        date_range_expired:'Вибраний діапазон минув за часом Туреччини.',search_declined:'Пошук не підтверджено.',
        previous_attempt_unresolved:'Попередню спробу потрібно розглянути окремо.',
        monitoring_suspended:'Потрібне ручне відновлення моніторингу.',storage_blocked:'Сховище заблоковане.',
        challenge_failed:'Захисна перевірка завершилася помилкою.',http_429:'Сервіс обмежив запити.',
        slot_disappeared:'Місце стало недоступним.',browser_closed:'Вікно браузера закрите.',
        browser_crash:'Браузер аварійно завершився.',submission_network_failure:'Мережева помилка під час надсилання.',
        confirmation_timeout:'Минув час очікування підтвердження.',booked:'Бронювання підтверджене.',
        expired:'Час утримання минув.',error:'Виконання перервано помилкою.',
      };
      report('WAIT_ENDED reason='+reason+' · '+explanations[reason]);

      if(started){attempt?.state('UNKNOWN');report('UNKNOWN · перед наступною спробою перевірте «Мої записи».');}
    }finally{
      try{await browser?.close();}finally{db?.close();storage.close();rl.close();process.off('SIGINT',interrupt);process.off('SIGTERM',terminate);}
    }
  }
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  if(process.platform==='win32' && stdout.isTTY && process.env.SystemRoot){
    const cp=spawnSync(join(process.env.SystemRoot,'System32','chcp.com'),['65001'],{stdio:'inherit'});
    if(cp.status!==0)console.error('UTF-8: chcp 65001');
  }
  main().catch(e=>{console.error(String(e?.message).includes('збирач')?e.message:'Live CLI зупинено. Перевірте стан сховища, поля та офіційну форму.');process.exitCode=1;});
}
