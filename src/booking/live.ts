import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright';
import { parsePhoneNumberFromString, validatePhoneNumberLength, type CountryCode } from 'libphonenumber-js/max';
import { validDate } from '../core.js';
import { parsePeriod } from '../view.js';
import { options } from './live-options.js';
import { selectFormSlot, stillSelected } from './browser.js';
import { classify,type Slot } from '../model.js';
import { matchingSlots, validateTiming } from './job.js';
import type { Result } from '../request-coordinator.js';

export type LiveJob={date:string;start:string;end:string;tractor:string;trailer:string;loaded:boolean;document:string;mrn:string;category:string;nationality:string;country:string;phone:string};

export class LiveValidationError extends Error {
  readonly reasons: string[];
  constructor(reasons: string[]) {
    super(`Form validation failed. Reasons:\n${reasons.map((r) => `>>> ${r}`).join('\n')}`);
    this.name = 'LiveValidationError';
    this.reasons = reasons;
  }
}

export function validate(job:LiveJob, opts?: { endDate?: string; now?: Date }) {
  const reasons: string[] = [];
  const dateValid = validDate(job.date);
  if (!dateValid) {
    reasons.push(`Invalid date "${job.date}": expected YYYY-MM-DD`);
  }

  let periodValid = false;
  try {
    parsePeriod(job.date, job.start + '-' + job.end);
    periodValid = true;
  } catch (e) {
    reasons.push(`Invalid time range "${job.start}-${job.end}": ${e instanceof Error ? e.message : 'expected HH:mm-HH:mm (start < end, up to 24:00)'}`);
  }

  if (opts?.now && dateValid && periodValid) {
    const endDate = opts.endDate ?? job.date;
    try {
      validateTiming({ date: endDate, start: job.start, end: job.end }, opts.now);
    } catch {
      reasons.push(`Date or time range (${endDate} ${job.start}-${job.end}) has already passed in Turkey time (Europe/Istanbul)`);
    }
  }

  const tractor = job.tractor.trim();
  if (!tractor) {
    reasons.push('Invalid tractor plate: required');
  } else if (tractor.length > 20) {
    reasons.push(`Invalid tractor plate: too long (${tractor.length} chars, max 20)`);
  }

  const trailer = job.trailer.trim();
  if (trailer.length > 20) {
    reasons.push(`Invalid trailer plate: too long (${trailer.length} chars, max 20)`);
  }

  if (job.loaded) {
    if (!options.inBelgeTuru.some((item) => item.value === job.document)) {
      reasons.push(`Invalid document type "${job.document}": allowed values are ${options.inBelgeTuru.map((i) => i.value).join(', ')}`);
    }
    const mrn = job.mrn.trim();
    if (job.document === '1' && !mrn) {
      reasons.push('Invalid MRN: required for Transit Declaration (T1)');
    } else if (mrn.length > 30) {
      reasons.push(`Invalid MRN: too long (${mrn.length} chars, max 30)`);
    }
  } else if (job.mrn.length > 30) {
    reasons.push(`Invalid MRN: too long (${job.mrn.length} chars, max 30)`);
  }

  if (!options.inKategori.some((item) => item.value === job.category)) {
    reasons.push(`Invalid category "${job.category}": unknown option`);
  }
  if (!options.inUyruk.some((item) => item.value === job.nationality)) {
    reasons.push(`Invalid nationality "${job.nationality}": unknown option`);
  }

  const countryMeta = options.inCountry.find((item) => item.value === job.country);
  if (!countryMeta) {
    reasons.push(`Invalid phone country "${job.country}": unknown country code`);
  } else {
    const dialLabel = `${job.country} (+${countryMeta.dial})`;
    const rawPhone = job.phone.trim();
    if (!rawPhone) {
      reasons.push(`Invalid phone number: value is required for country ${dialLabel}`);
    } else {
      const lengthIssue = validatePhoneNumberLength(rawPhone, job.country as CountryCode);
      if (lengthIssue === 'TOO_SHORT') {
        reasons.push(`Invalid phone number: too short for country ${dialLabel}`);
      } else if (lengthIssue === 'TOO_LONG') {
        reasons.push(`Invalid phone number: too long for country ${dialLabel}`);
      } else if (lengthIssue === 'NOT_A_NUMBER') {
        reasons.push(`Invalid phone number: not a valid phone number for country ${dialLabel}`);
      } else if (lengthIssue === 'INVALID_LENGTH') {
        reasons.push(`Invalid phone number: invalid length for country ${dialLabel}`);
      } else {
        const phone = parsePhoneNumberFromString(rawPhone, { defaultCountry: job.country as CountryCode, extract: false });
        if (phone?.ext) {
          reasons.push('Invalid phone number: extensions are not allowed');
        } else if (phone?.country && phone.country !== job.country) {
          reasons.push(`Invalid phone number: belongs to ${phone.country}, not selected country ${dialLabel}`);
        } else if (!phone?.isValid()) {
          reasons.push(`Invalid phone number: invalid format for country ${dialLabel}`);
        }
      }
    }
  }

  if (reasons.length > 0) {
    throw new LiveValidationError(reasons);
  }

  const phone = parsePhoneNumberFromString(job.phone, { defaultCountry: job.country as CountryCode, extract: false })!;
  return { ...job, phone: String(phone.nationalNumber) };
}
export function evaluateCandidate(job:LiveJob,result:Result,now:Date){
  const slots=result.data?.gun===job.date ? result.data.dilimler : [];
  const available=slots.filter(slot=>classify(slot)==='AVAILABLE').length;
  const matching=matchingSlots(job,slots,now);
  const reason = result.state!=='fresh' || result.restored ? 'not_fresh' :
    result.data?.gun!==job.date ? 'wrong_or_missing_date' :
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
    if((await el.locator('option:checked').innerText()).trim()!==expected?.label)throw Error('Option list changed for '+key);
  }
  if(j.loaded){
    const optional=await page.locator('#inBelgeTuru option:checked').getAttribute('data-mrn')==='0';
    if(!optional && !j.mrn)throw Error('MRN is required');
    values.inMrn=j.mrn;
  }
  for(const [key,value] of Object.entries(values))await page.locator('#'+key).fill(value);
  await page.locator('#kanalWhatsApp').check();
  measure?.('form_fill_ms',fillStart);
  const validationStart=performance.now();
  for(const [key,value] of Object.entries({...values,...selects})){
    const actual=await page.locator('#'+key).inputValue();
    if((key==='inPhone'?actual.replace(/\D/g,''):actual)!==value)throw Error('Check field '+key);
  }
  if(!await page.locator('#kanalWhatsApp').isChecked() || await page.locator('#inDorseYok').isChecked()!==!j.trailer || !await page.locator(j.loaded?'#yukVar':'#yukYok').isChecked())throw Error('Form state changed');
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
