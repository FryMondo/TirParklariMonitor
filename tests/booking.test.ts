import { describe,it,expect,vi,beforeAll,afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { parseResponse, type Slot } from '../src/model.js';
import { HttpError, type fetchDate } from '../src/http.js';
import { jobSchema, normalizePhone, selectSlot, validateTiming, type Job } from '../src/booking/job.js';
import { checkAvailability, verifySelected } from '../src/booking/availability.js';
import { loadJob, saveJob } from '../src/booking/secure-store.js';
import { installSafety, prepareForm, stillSelected, turnstileState } from '../src/booking/browser.js';
import { calendarDates, fetchCalendar } from '../src/booking/calendar.js';

const job:Job=jobSchema.parse({date:'2026-11-04',start:'00:00',end:'24:00',tractor:'AA1234AA',trailer:'BB1234BB',mrn:'TEST-MRN-123',country:'UA',phone:'671234567',email:'test@example.invalid'});
const now=()=>new Date('2026-11-02T09:00:00Z');
const fixture=JSON.parse(await readFile(new URL('./fixtures/2026-11-04.json',import.meta.url),'utf8'));
const response=parseResponse(fixture,job.date),available=response.dilimler.find(s=>s.baslangic==='15:00')!;
const mk=(start:string,end:string,kalan:number,acik=kalan>0):Slot=>({baslangicDakika:Number(start.slice(0,2))*60+Number(start.slice(3)),baslangic:start,bitis:end,kapasite:17,kalan,acik,kapali:false});
const signal=new AbortController().signal;
const calendar=async()=>['2026-11-02','2026-11-03','2026-11-04','2026-11-05'];

describe('Вибір інтервалів та API',()=>{
  it('підтримує 00:00–24:00 і вибирає найраніший підтверджений 30-хвилинний інтервал',()=>{
    const slots=[mk('23:30','24:00',2),mk('08:00','08:30',1),mk('07:30','08:00',0)];
    expect(selectSlot(job,slots,now())?.baslangic).toBe('08:00');
    expect(selectSlot(job,[slots[0]],now())?.bitis).toBe('24:00');
    expect(selectSlot(job,[mk('08:00','09:00',3)],now())).toBeUndefined();
  });
  it('не включає часткові перетини та невідомі стани',()=>{
    const j={...job,start:'14:15',end:'15:45'};
    expect(selectSlot(j,[mk('14:00','14:30',1),mk('15:30','16:00',1)],now())).toBeUndefined();
    expect(selectSlot(j,[mk('14:30','15:00',2,false)],now())).toBeUndefined();
    expect(selectSlot(j,[mk('14:30','15:00',1)],now())?.baslangic).toBe('14:30');
  });
  it('не перевіряє API для майбутньої дати поза вікном',async()=>{
    const client=vi.fn() as unknown as typeof fetchDate;
    expect(await checkAvailability({...job,date:'2026-11-09'},signal,{now,client,calendar})).toEqual({kind:'WAITING_DATE'});expect(client).not.toHaveBeenCalled();
  });
  it('повертає відсутність місць для зайнятого або невідомого інтервалу',async()=>{
    const data={...response,dilimler:[mk('15:00','15:30',0),mk('16:00','16:30',2,false)]};
    const client=vi.fn(async()=>data) as unknown as typeof fetchDate;
    expect((await checkAvailability(job,signal,{now,client,calendar})).kind).toBe('NO_SLOT');
  });
  it('обмежує повтори, враховує 429 та не обходить захист',async()=>{
    const pause=vi.fn(async(_ms:number,_signal:AbortSignal)=>{});let count=0;
    const client=vi.fn(async()=>{if(++count<3)throw new HttpError('temporary',0,0,true);return response;}) as unknown as typeof fetchDate;
    expect((await checkAvailability(job,signal,{now,client,pause,calendar})).kind).toBe('AVAILABLE');expect(pause.mock.calls.map(c=>c[0])).toEqual([5000,10000]);
    const limited=vi.fn(async()=>{throw new HttpError('429',429,600000);}) as unknown as typeof fetchDate;
    expect(await checkAvailability(job,signal,{now,client:limited,calendar})).toMatchObject({kind:'RETRY',delayMs:600000});expect(limited).toHaveBeenCalledTimes(1);
    const denied=vi.fn(async()=>{throw new HttpError('403',403);}) as unknown as typeof fetchDate;
    expect((await checkAvailability(job,signal,{now,client:denied,calendar})).kind).toBe('STOP');
  });
  it('читає дати із календаря та не сприймає сторінку захисту як порожній календар',async()=>{
    const html='<div id="gunSekmeleri"><button data-gun="2026-11-04"></button></div><button data-gun="2026-12-01"></button>';
    expect(calendarDates(html)).toEqual(['2026-11-04']);expect(()=>calendarDates('<html>Захисна перевірка</html>')).toThrow();
    const client=vi.fn(async()=>new Response(html,{status:200,headers:{'content-type':'text/html'}})) as unknown as typeof fetch;
    expect(await fetchCalendar(signal,1000,client)).toEqual(['2026-11-04']);
    const unavailable=vi.fn(async()=>{throw new HttpError('429',429,900000);});
    expect(await checkAvailability(job,signal,{now,calendar:unavailable})).toMatchObject({kind:'RETRY',delayMs:900000});
  });
  it('перед завершенням перевіряє вибраний інтервал і не трактує невідомий стан як зайнятий',async()=>{
    const client=(slot:Slot|undefined)=>(vi.fn(async()=>({...response,dilimler:slot?[slot]:[]})) as unknown as typeof fetchDate);
    expect((await verifySelected(job,available,signal,{now,client:client(available)})).kind).toBe('AVAILABLE');
    expect((await verifySelected(job,available,signal,{now,client:client({...available,kalan:0,acik:false})})).kind).toBe('NO_SLOT');
    expect((await verifySelected(job,available,signal,{now,client:client({...available,acik:false})})).kind).toBe('RETRY');
    expect((await verifySelected(job,available,signal,{now,client:client(undefined)})).kind).toBe('RETRY');
  });
  it('перевіряє телефон і час Туреччини',()=>{
    expect(normalizePhone('+380 67 123 45 67')).toBe('671234567');expect(normalizePhone('0671234567')).toBe('671234567');
    expect(()=>normalizePhone('abc')).toThrow();expect(()=>validateTiming(job,new Date('2026-11-04T21:00:00Z'))).toThrow();
    expect(jobSchema.safeParse({...job,start:'24:00'}).success).toBe(false);
  });
});
describe('Зашифрований файл завдання',()=>{
  it('не містить відкритих даних і відкривається лише з правильним паролем',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'booking-secure-'));
    try{const path=await saveJob(job,'long-test-password',dir),raw=await readFile(path,'utf8');
      for(const secret of [job.tractor,job.trailer,job.mrn,job.phone,job.email])expect(raw).not.toContain(secret);
      expect(await loadJob(path,'long-test-password')).toEqual(job);await expect(loadJob(path,'wrong-password')).rejects.toThrow();
    }finally{await rm(dir,{recursive:true,force:true});}
  });
});
describe('Playwright на локальній тестовій формі',()=>{
  let browser:Browser,server:Server,base:string,posts=0;
  beforeAll(async()=>{
    const html=await readFile(new URL('./fixtures/booking-form.html',import.meta.url));
    server=createServer((req,res)=>{if(req.method==='POST')posts++;res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.end(html);});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
    browser=await chromium.launch({headless:true});
  },30000);
  afterAll(async()=>{await browser?.close();if(server)await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()));});
  it('заповнює форму та блокує POST і кнопки підтвердження',async()=>{
    posts=0;const context=await browser.newContext({serviceWorkers:'block'});
    try {await installSafety(context);const page=await context.newPage();await page.goto(base);
      expect(await prepareForm(page,job,available)).toBe('READY');expect(await turnstileState(page)).toBe('PRESENT');
      expect(await page.locator('#inCekici').inputValue()).toBe(job.tractor);expect(await page.locator('#inDorse').inputValue()).toBe(job.trailer);
      expect(await page.locator('#inMrn').inputValue()).toBe(job.mrn);expect(await page.locator('#inPhone').inputValue()).toBe(job.phone);expect(await page.locator('#inEposta').inputValue()).toBe(job.email);
      expect(await page.locator('#inBelgeTuru').inputValue()).toBe('1');expect(await page.locator('#inKategori').inputValue()).toBe('5');expect(await page.locator('#inUyruk').inputValue()).toBe('2');
      expect(await page.locator('#yukVar').isChecked()).toBe(true);expect(await page.locator('#kanalEposta').isChecked()).toBe(true);
      await page.locator('#btnGonder').click();expect(await page.locator('#kapiOnay').evaluate((el:HTMLDialogElement)=>el.open)).toBe(false);
      await page.locator('#kapiOnay').evaluate((el:HTMLDialogElement)=>el.showModal());
      await page.locator('#btnKapiEvet').click();
      await page.locator('#kapiOnay').evaluate((el:HTMLDialogElement)=>el.close());
      expect(await page.evaluate(async()=>{try{await fetch('/booking',{method:'POST',body:'test'});return 'sent';}catch{return 'blocked';}})).toBe('blocked');
      expect(posts).toBe(0);
      await page.evaluate(()=>{const input=document.createElement('input');input.type='hidden';input.name='cf-turnstile-response';input.value='local-test';document.querySelector('#turnstile')!.append(input);});
      expect(await turnstileState(page)).toBe('RESPONSE_PRESENT');
      await page.locator('.slot').evaluate(el=>el.setAttribute('aria-pressed','false'));expect(await stillSelected(page,job,available)).toBe(false);
    }finally{await context.close();}
  },30000);
  it('повідомляє про зникнення місця чи відсутність дати',async()=>{
    const context=await browser.newContext({serviceWorkers:'block'});
    try {await installSafety(context);const page=await context.newPage();await page.goto(base);
      await page.locator('.slot').evaluate((el:HTMLButtonElement)=>{el.disabled=true;});
      expect(await prepareForm(page,job,available)).toBe('SLOT_UNAVAILABLE');
      expect(await prepareForm(page,{...job,date:'2026-11-05'},available)).toBe('DATE_UNAVAILABLE');
    } finally {await context.close();}
  },30000);
  it('виявляє, коли місце зникає під час заповнення форми',async()=>{
    const context=await browser.newContext({serviceWorkers:'block'});
    try {await installSafety(context);const page=await context.newPage();await page.goto(base);
      await page.locator('#inCekici').evaluate(el=>el.addEventListener('input',()=>{const slot=document.querySelector<HTMLButtonElement>('.slot')!;slot.disabled=true;slot.setAttribute('aria-pressed','false');}));
      expect(await prepareForm(page,job,available)).toBe('SLOT_UNAVAILABLE');
    } finally {await context.close();}
  },30000);
});
