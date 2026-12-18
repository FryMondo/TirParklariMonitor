import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { jobSchema, normalizePhone, selectSlot, validateTiming, type Job } from '../src/booking/job.js';
import { checkAvailability, verifySelected } from '../src/booking/availability.js';
import { loadJob, saveJob } from '../src/booking/secure-store.js';
import { createBrowser, prepareForm, siteUrl, stillSelected, turnstileState } from '../src/booking/browser.js';
import type { Page } from 'playwright';
import type { Slot } from '../src/model.js';

const controller=new AbortController();
let muted=false;
const terminalOutput=new Writable({write(chunk,_encoding,done){if(!muted)stdout.write(chunk);done();}});
const rl=createInterface({input:stdin,output:terminalOutput,terminal:!!stdin.isTTY});
const stop=()=>controller.abort();
process.once('SIGINT',stop);process.once('SIGTERM',stop);rl.on('SIGINT',stop);
async function ask(prompt:string):Promise<string> {return (await rl.question(prompt,{signal:controller.signal})).trim();}
async function password(prompt:string):Promise<string> {
  if(!stdin.isTTY)throw new Error('An interactive terminal is required to enter a password.');
  stdout.write(prompt);muted=true;
  try{return await rl.question('',{signal:controller.signal});}finally{muted=false;stdout.write('\n');}
}
async function enterJob():Promise<Job> {
  const date=await ask('Date (YYYY-MM-DD): '),start=await ask('Start (HH:mm): '),end=await ask('End (HH:mm, 24:00 allowed): ');
  const tractor=await ask('Tractor plate: '),trailer=await ask('Trailer plate: '),mrn=await ask('MRN number: ');
  const country=(await ask('Phone country [UA]: ')).toUpperCase()||'UA';
  if(country!=='UA')throw new Error('Only phone country UA (+380) is supported at this stage.');
  const phone=normalizePhone(await ask('UA phone number: ')),email=await ask('Email: ');
  const parsed=jobSchema.safeParse({date,start,end,tractor,trailer,mrn,country,phone,email});
  if(!parsed.success)throw new Error(`Check fields: ${parsed.error.issues.map(i=>`${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return parsed.data;
}
async function obtainJob():Promise<Job> {
  const index=process.argv.indexOf('--load');
  if(index>=0){const path=process.argv[index+1];if(!path)throw new Error('Specify a file path after --load.');return loadJob(path,await password('Encrypted job password: '));}
  return enterJob();
}
async function waitForReview(page:Page,job:Job,slot:Slot):Promise<'DONE'|'LOST'|'CLOSED'> {
  const review=new AbortController();
  const onStop=()=>review.abort();controller.signal.addEventListener('abort',onStop,{once:true});
  const answer=rl.question('Press Enter in terminal to finish review: ',{signal:review.signal}).then(()=>true).catch(()=>false);
  try {
    while(!controller.signal.aborted) {
      if(await Promise.race([answer,sleep(2000,undefined,{signal:controller.signal}).then(()=>false)]))return 'DONE';
      if(page.isClosed())return 'CLOSED';
      if(!await stillSelected(page,job,slot) || !selectSlot(job,[slot],new Date()))return 'LOST';
    }
    return 'CLOSED';
  } finally {review.abort();controller.signal.removeEventListener('abort',onStop);}
}
async function wait(ms:number):Promise<void> {
  while(ms>0) {const part=Math.min(ms,2_147_483_647);await sleep(part,undefined,{signal:controller.signal});ms-=part;}
}
async function main():Promise<void> {
  console.log('Booking CLI - safe form preparation. Submitting and sending OTP are disabled.');
  const job=await obtainJob();validateTiming(job,new Date());
  console.log('\nFixed values: Hamzabeyli; loaded; T1 (1); Cadirli (5); YABANCI (2); UA phone (+380); email verification.');
  if(!['y','yes'].includes((await ask('Confirm these match your documents and vehicle? (y/n): ')).toLowerCase())) {console.log('Job cancelled.');return;}
  if(!process.argv.includes('--load') && ['y','yes'].includes((await ask('Save job locally in an encrypted file? (y/n): ')).toLowerCase())) {
    const p=await password('Encryption password (at least 12 chars): '),confirm=await password('Repeat password: ');
    if(p!==confirm)throw new Error('Passwords do not match; file not created.');
    const path=await saveJob(job,p);console.log(`Encrypted job saved: ${path}`);
  }
  console.log('Checking roughly every 60 seconds. If Telegram monitor is running, its requests share the rate budget.');
  while(!controller.signal.aborted) {
    const result=await checkAvailability(job,controller.signal);
    if(result.kind==='STOP'){console.log(result.reason);return;}
    if(result.kind==='RETRY'){console.log(`${result.reason} Next check no earlier than ${Math.ceil(result.delayMs/1000)} s.`);await wait(result.delayMs);continue;}
    if(result.kind==='WAITING_DATE'){console.log('Date is outside the calendar window; waiting for it to open.');await wait(60000);continue;}
    if(result.kind==='NO_SLOT'){console.log('No matching confirmed slot available; retrying.');await wait(60000);continue;}
    const slot=result.slot;
    console.log(`Found ${job.date} ${slot.baslangic}-${slot.bitis}. Opening visible browser to prepare form.`);
    const browser=await createBrowser();
    let nextDelay=60000;
    try {
      const response=await browser.page.goto(siteUrl(),{waitUntil:'domcontentloaded',timeout:30000});
      if(!response?.ok())throw new Error('Page is unavailable or protected.');
      console.log('If the page asks for a security check, complete it manually in the browser. Safe mode blocks all POST requests.');
      await browser.page.locator('#gunSekmeleri').waitFor({state:'visible',timeout:120000});
      const prepared=await prepareForm(browser.page,job,slot);
      if(prepared==='DATE_UNAVAILABLE') {console.log('Date is not in the site calendar yet; returning to waiting.');}
      else if(prepared==='SLOT_UNAVAILABLE' || !selectSlot(job,[slot],new Date())) {console.log('Slot is no longer available; returning to checks.');}
      else {
        const checked=await verifySelected(job,slot,controller.signal);
        if(checked.kind==='STOP'){console.log(checked.reason);return;}
        if(checked.kind==='RETRY'){nextDelay=checked.delayMs;console.log(`${checked.reason} Next check no earlier than ${Math.ceil(nextDelay/1000)} s.`);}
        else if(checked.kind!=='AVAILABLE' || !await stillSelected(browser.page,job,slot))console.log('Slot is no longer available; returning to checks.');
        else {
        const turnstile=await turnstileState(browser.page);
        console.log(turnstile==='RESPONSE_PRESENT'?'Browser received Turnstile response; server verification was not performed.':turnstile==='PRESENT'?'Turnstile widget is present without a response yet; interact with it manually if needed.':'Turnstile widget is not visible; check state unknown.');
        console.log('Form prepared. Review fields and warnings in the browser. Submit and gate confirmation were not clicked; all POST requests are blocked.');
        const review=await waitForReview(browser.page,job,slot);
        if(review==='DONE'||review==='CLOSED')return;
        console.log('Selected slot disappeared or became outdated; returning to checks.');
        }
      }
    } catch(e) {
      if(controller.signal.aborted)throw e;
      // Playwright exceptions can contain personal field values; do not log them.
      console.error('Failed to safely prepare or verify the form. Check the site, browser, and protection state.');return;
    } finally {await browser.close();}
    await wait(nextDelay);
  }
}
main().catch(e=>{if(!controller.signal.aborted){console.error(e instanceof Error && !/playwright|locator|browser|page/i.test(e.message)?e.message:'Preparation error. Check settings and Playwright browser availability.');process.exitCode=1;}else console.log('\nStopped.');}).finally(()=>{rl.close();process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);});
