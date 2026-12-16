import { chromium, type BrowserContext, type Page } from 'playwright';
import type { Slot } from '../model.js';
import type { Job } from './job.js';
export { SITE_URL } from './constants.js';

export type Preparation='READY'|'SLOT_UNAVAILABLE'|'DATE_UNAVAILABLE';

// The context is fresh, service workers are disabled and every non-read-only
// request is blocked, including requests initiated by page scripts or the user.
export async function installSafety(context:BrowserContext):Promise<void> {
  await context.route('**/*',async route=>{
    const request=route.request(),method=request.method().toUpperCase();
    if(method!=='GET' && method!=='HEAD') {await route.abort('blockedbyclient');return;}
    const url=new URL(request.url());
    if(url.searchParams.has('handler')) {await route.abort('blockedbyclient');return;}
    await route.continue();
  });
  await context.addInitScript(()=>{
    document.addEventListener('submit',event=>{event.preventDefault();event.stopImmediatePropagation();},true);
    document.addEventListener('click',event=>{
      const target=event.target;
      if(target instanceof Element && target.closest('#btnGonder,#btnKapiEvet,#btnDogrula,#btnTekrar,#btnSmsIle')) {event.preventDefault();event.stopImmediatePropagation();}
    },true);
  });
}
export async function createBrowser():Promise<{context:BrowserContext;page:Page;close:()=>Promise<void>}> {
  const browser=await chromium.launch({headless:false});
  try {
    const context=await browser.newContext({serviceWorkers:'block',acceptDownloads:false});
    await installSafety(context);
    const page=await context.newPage();page.setDefaultTimeout(15000);
    return {context,page,close:async()=>{await context.close();await browser.close();}};
  } catch(e) {await browser.close();throw e;}
}
function slotSelector(slot:Slot):string {return `#slotIzgara .slot[data-dakika="${slot.baslangicDakika}"]`;}
export async function stillSelected(page:Page,job:Pick<Job,'date'>,slot:Slot):Promise<boolean> {
  const tab=page.locator(`#gunSekmeleri [data-gun="${job.date}"]`),button=page.locator(slotSelector(slot));
  if(await tab.count()!==1 || await button.count()!==1)return false;
  return await tab.getAttribute('aria-selected')==='true' && await button.getAttribute('aria-pressed')==='true' && await button.isEnabled() && await button.getAttribute('data-saat')===`${slot.baslangic}–${slot.bitis}`;
}
export async function selectFormSlot(page:Page,job:Pick<Job,'date'>,slot:Slot,measure?:(name:string,start:number)=>void):Promise<Preparation> {
  const dateStart=performance.now();
  const date=page.locator(`#gunSekmeleri [data-gun="${job.date}"]`);
  if(await date.count()!==1)return 'DATE_UNAVAILABLE';
  await date.click();
  await page.waitForFunction(day=>document.querySelector('#slotIzgara')?.getAttribute('data-anahtar')?.startsWith(`${day}|`)===true,job.date,{timeout:15000});
  measure?.('date_selection_ms',dateStart);
  const slotStart=performance.now();
  const button=page.locator(slotSelector(slot));
  if(await button.count()!==1 || !await button.isEnabled() || await button.getAttribute('data-saat')!==`${slot.baslangic}–${slot.bitis}`)return 'SLOT_UNAVAILABLE';
  await button.click();
  if(!await stillSelected(page,job,slot))return 'SLOT_UNAVAILABLE';
  measure?.('slot_selection_ms',slotStart);
  return 'READY';
}
export async function prepareForm(page:Page,job:Job,slot:Slot):Promise<Preparation> {
  const selected=await selectFormSlot(page,job,slot);
  if(selected!=='READY')return selected;
  await page.locator('#inCekici').fill(job.tractor);
  if(await page.locator('#inDorseYok').isChecked())await page.locator('#inDorseYok').uncheck();
  await page.locator('#inDorse').fill(job.trailer);
  await page.locator('#yukVar').check();
  await page.locator('#inBelgeTuru').selectOption('1');
  await page.locator('#inMrn').fill(job.mrn);
  await page.locator('#inKategori').selectOption('5');
  await page.locator('#inUyruk').selectOption('2');
  await page.locator('#inCountry').selectOption('UA');
  const dial=await page.locator('#inCountry option:checked').getAttribute('data-dial');
  if(dial!=='380')throw new Error('Код країни UA змінився на сайті.');
  await page.locator('#inPhone').fill(job.phone);
  await page.locator('#kanalEposta').check();
  await page.locator('#inEposta').fill(job.email);
  const expected:Record<string,string>={'#inCekici':job.tractor,'#inDorse':job.trailer,'#inMrn':job.mrn,'#inBelgeTuru':'1','#inKategori':'5','#inUyruk':'2','#inCountry':'UA','#inEposta':job.email};
  for(const [selector,value] of Object.entries(expected))if((await page.locator(selector).inputValue()).trim()!==value)throw new Error(`Сайт змінив значення поля ${selector}; перевірте форму вручну.`);
  const phone=(await page.locator('#inPhone').inputValue()).replace(/\D/g,'');
  if(phone!==job.phone || !await page.locator('#yukVar').isChecked() || !await page.locator('#kanalEposta').isChecked() || await page.locator('#inDorseYok').isChecked())throw new Error('Значення форми не збігаються з введеними даними.');
  if(!await stillSelected(page,job,slot))return 'SLOT_UNAVAILABLE';
  return 'READY';
}
export async function turnstileState(page:Page):Promise<'RESPONSE_PRESENT'|'PRESENT'|'NOT_VISIBLE'> {
  const widget=page.locator('#turnstile');
  if(!await widget.count() || !await widget.isVisible())return 'NOT_VISIBLE';
  const response=page.locator('[name="cf-turnstile-response"]');
  if(await response.count() && await response.first().evaluate((el:HTMLInputElement)=>el.value.length>0))return 'RESPONSE_PRESENT';
  return 'PRESENT';
}
