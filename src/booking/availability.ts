import { setTimeout as sleep } from 'node:timers/promises';
import { fetchDate, HttpError } from '../http.js';
import { selectSlot, validateTiming, type Job } from './job.js';
import { fetchCalendar } from './calendar.js';
import { classify, type Slot } from '../model.js';

export type CheckResult = {kind:'WAITING_DATE'} | {kind:'NO_SLOT'} | {kind:'AVAILABLE';slot:Slot} | {kind:'RETRY';delayMs:number;reason:string} | {kind:'STOP';reason:string};
export async function checkAvailability(job:Job,signal:AbortSignal,options:{now?:()=>Date;client?:typeof fetchDate;calendar?:typeof fetchCalendar;pause?:(ms:number,signal:AbortSignal)=>Promise<void>;timeoutMs?:number}={}):Promise<CheckResult> {
  const now=options.now??(()=>new Date()),client=options.client??fetchDate,calendar=options.calendar??fetchCalendar,pause=options.pause??(async(ms,signal)=>{await sleep(ms,undefined,{signal});});
  try{validateTiming(job,now());}catch{return {kind:'STOP',reason:'Date or time range has already passed in Turkey time.'};}
  for(let attempt=0;attempt<3;attempt++) {
    try {
      const dates=await calendar(signal,options.timeoutMs??10000);
      if(!dates.includes(job.date))return {kind:'WAITING_DATE'};
      const data=await client(job.date,options.timeoutMs??10000,signal);
      try{validateTiming(job,now());}catch{return {kind:'STOP',reason:'Date or time range has already passed in Turkey time.'};}
      const slot=selectSlot(job,data.dilimler,now());return slot?{kind:'AVAILABLE',slot}:{kind:'NO_SLOT'};
    } catch(e) {
      if(signal.aborted)throw e;
      if(e instanceof HttpError && e.status===429)return {kind:'RETRY',delayMs:Math.max(300000,e.retryAfterMs),reason:'HTTP 429 rate limit; reducing check frequency.'};
      if(e instanceof HttpError && (e.status===401||e.status===403||e.certificateError))return {kind:'STOP',reason:'Access or certificate verification was rejected. Check the site and network; protection is not bypassed.'};
      if(e instanceof HttpError && e.temporary) {
        if(attempt<2){await pause(5000*2**attempt,signal);continue;}
        return {kind:'RETRY',delayMs:120000,reason:'Temporary API error after retries.'};
      }
      return {kind:'STOP',reason:'API response is invalid or its structure changed; automatic checks stopped.'};
    }
  }
  return {kind:'STOP',reason:'Check stopped.'};
}
export async function verifySelected(job:Job,slot:Slot,signal:AbortSignal,options:{now?:()=>Date;client?:typeof fetchDate;timeoutMs?:number}={}):Promise<CheckResult> {
  const now=options.now??(()=>new Date()),client=options.client??fetchDate;
  try {
    const data=await client(job.date,options.timeoutMs??10000,signal);
    const current=data.dilimler.find(s=>s.baslangic===slot.baslangic && s.bitis===slot.bitis);
    if(!current || classify(current)==='UNKNOWN')return {kind:'RETRY',delayMs:120000,reason:'Current state of the selected slot is unknown.'};
    if(!selectSlot(job,[current],now()))return {kind:'NO_SLOT'};
    return {kind:'AVAILABLE',slot:current};
  } catch(e) {
    if(signal.aborted)throw e;
    if(e instanceof HttpError && e.status===429)return {kind:'RETRY',delayMs:Math.max(300000,e.retryAfterMs),reason:'HTTP 429 rate limit; reducing check frequency.'};
    if(e instanceof HttpError && (e.status===401||e.status===403||e.certificateError))return {kind:'STOP',reason:'Access or certificate verification was rejected. Protection is not bypassed.'};
    if(e instanceof HttpError && e.temporary)return {kind:'RETRY',delayMs:120000,reason:'Failed to re-verify the selected slot.'};
    return {kind:'STOP',reason:'API response is invalid or its structure changed; check stopped.'};
  }
}
