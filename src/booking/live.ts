import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright';
import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/max';
import { validDate } from '../core.js';
import { parsePeriod } from '../view.js';
import { options } from './live-options.js';
import { selectFormSlot, stillSelected } from './browser.js';
import { classify,type Slot } from '../model.js';
import { matchingSlots } from './job.js';
import type { Result } from '../request-coordinator.js';

export type LiveJob={date:string;start:string;end:string;tractor:string;trailer:string;loaded:boolean;document:string;mrn:string;category:string;nationality:string;country:string;phone:string};
export function validate(job:LiveJob) {
  if(!validDate(job.date))throw Error('Невірна дата');
  parsePeriod(job.date,job.start+'-'+job.end);
  if(!job.tractor.trim() || job.tractor.length>20 || job.trailer.length>20 || job.mrn.length>30)throw Error('Перевірте номери та документ');
  if(job.loaded && job.document==='1' && !job.mrn.trim())throw Error('Потрібен MRN для T1');
  for(const [list,value] of [[options.inKategori,job.category],[options.inUyruk,job.nationality],[options.inCountry,job.country],...(job.loaded?[[options.inBelgeTuru,job.document] as const]:[])] as const){
    if(!list.some(item=>item.value===value))throw Error('Невідомий варіант форми');
  }
  const phone=parsePhoneNumberFromString(job.phone,{defaultCountry:job.country as CountryCode,extract:false});
  if(!phone?.isValid() || phone.country!==job.country || phone.ext)throw Error('Номер не відповідає вибраній країні');
  return {...job,phone:String(phone.nationalNumber)};
}
export function evaluateCandidate(job:LiveJob,result:Result,now:Date){
  const slots=result.data?.gun===job.date ? result.data.dilimler : [];
  const available=slots.filter(slot=>classify(slot)==='AVAILABLE').length;
  const matching=matchingSlots(job,slots,now);
  const reason = result.state!=='fresh' || result.restored ? 'not_fresh' :
    result.data?.gun!==job.date ? 'wrong_or_missing_date' :
    result.recovery?.phase!=='normal' ? 'recovery_in_progress' :
    matching.length ? 'accepted' : 'no_matching_slot';
  return {available,matching:matching.length,reason,slot:reason==='accepted'?matching[0]:undefined};
}
export function candidate(job:LiveJob,result:Result,now:Date){
  return evaluateCandidate(job,result,now).slot;
}

export class Attempt {
  constructor(readonly db:DatabaseSync){
    db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS live_attempt(id INTEGER PRIMARY KEY CHECK(id=1),job TEXT,date TEXT,slot TEXT,started INTEGER,state TEXT NOT NULL)');
  }
  get current(){return this.db.prepare('SELECT * FROM live_attempt WHERE id=1').get();}
  begin(date:string,slot:string){
    this.db.prepare("INSERT INTO live_attempt VALUES(1,?,?,?,?, 'PREPARING_FORM')").run(randomUUID(),date,slot,Date.now());
  }
  state(state:'SUBMISSION_PENDING'|'AWAITING_CONFIRMATION'|'HOLD_ACTIVE'|'VERIFYING_OTP'|'UNKNOWN'|'EXPIRED'|'BOOKED'|'CANCELLED'){
    this.db.prepare('UPDATE live_attempt SET state=? WHERE id=1').run(state);
  }
  clear(){this.db.exec('DELETE FROM live_attempt WHERE id=1');}
}

export async function fillLive(page:Page,j:LiveJob,slot:Slot,measure?:(name:string,start:number)=>void){
  const selected=await selectFormSlot(page,j,slot,measure);
  if(selected!=='READY')return selected;
  const fillStart=performance.now();
  const values:Record<string,string>={inCekici:j.tractor,inPhone:j.phone};
  await page.locator('#inDorseYok').setChecked(!j.trailer);
  if(j.trailer)values.inDorse=j.trailer;
  await page.locator(j.loaded?'#yukVar':'#yukYok').check();
  const selects:Record<string,string>={inKategori:j.category,inUyruk:j.nationality,inCountry:j.country};
  if(j.loaded)selects.inBelgeTuru=j.document;
  for(const [key,value] of Object.entries(selects)){
    const el=page.locator('#'+key);
    await el.selectOption(value);
    const expected=options[key as keyof typeof options].find(item=>item.value===value);
    if((await el.locator('option:checked').innerText()).trim()!==expected?.label)throw Error('Змінено список '+key);
  }
  if(j.loaded){
    const optional=await page.locator('#inBelgeTuru option:checked').getAttribute('data-mrn')==='0';
    if(!optional && !j.mrn)throw Error('Потрібен MRN');
    values.inMrn=j.mrn;
  }
  for(const [key,value] of Object.entries(values))await page.locator('#'+key).fill(value);
  await page.locator('#kanalWhatsApp').check();
  measure?.('form_fill_ms',fillStart);
  const validationStart=performance.now();
  for(const [key,value] of Object.entries({...values,...selects})){
    const actual=await page.locator('#'+key).inputValue();
    if((key==='inPhone'?actual.replace(/\D/g,''):actual)!==value)throw Error('Перевірте поле '+key);
  }
  if(!await page.locator('#kanalWhatsApp').isChecked() || await page.locator('#inDorseYok').isChecked()!==!j.trailer || !await page.locator(j.loaded?'#yukVar':'#yukYok').isChecked())throw Error('Форма змінилася');
  const selectedNow=await stillSelected(page,j,slot);measure?.('form_validation_ms',validationStart);
  return selectedNow?'READY':'SLOT_UNAVAILABLE';
}

export async function observe(page:Page){
  if(await page.locator('#viewDone').isVisible() && (await page.locator('#onayBaslik').innerText()).trim()==='Ваш запис підтверджено')return {state:'BOOKED'} as const;
  if(await page.locator('#formUst').isVisible() && /Час вийшов/i.test(await page.locator('#formUst').innerText()))return {state:'EXPIRED'} as const;
  if(await page.locator('#viewOtp #inKod').isVisible() && await page.locator('#inKod').isEnabled()){
    const timer=(await page.locator('#otpKalan').innerText()).match(/закріплено за вами.*?(\d+:\d{2})/i);
    if(timer)return {state:'HOLD_ACTIVE',remaining:timer[1],error:await page.locator('#otpHata').isVisible()} as const;
  }
  return {state:'WAIT'} as const;
}
