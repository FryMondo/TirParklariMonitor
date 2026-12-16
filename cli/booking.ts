import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { jobSchema, normalizePhone, selectSlot, validateTiming, type Job } from '../src/booking/job.js';
import { checkAvailability, verifySelected } from '../src/booking/availability.js';
import { loadJob, saveJob } from '../src/booking/secure-store.js';
import { createBrowser, prepareForm, SITE_URL, stillSelected, turnstileState } from '../src/booking/browser.js';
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
  if(!stdin.isTTY)throw new Error('Для введення пароля потрібен інтерактивний термінал.');
  stdout.write(prompt);muted=true;
  try{return await rl.question('',{signal:controller.signal});}finally{muted=false;stdout.write('\n');}
}
async function enterJob():Promise<Job> {
  const date=await ask('Дата (YYYY-MM-DD): '),start=await ask('Початок (HH:mm): '),end=await ask('Кінець (HH:mm, допускається 24:00): ');
  const tractor=await ask('Номер тягача: '),trailer=await ask('Номер причепа: '),mrn=await ask('Номер MRN: ');
  const country=(await ask('Країна телефону [UA]: ')).toUpperCase()||'UA';
  if(country!=='UA')throw new Error('На цьому етапі підтримується лише країна телефону UA (+380).');
  const phone=normalizePhone(await ask('Номер телефону UA: ')),email=await ask('Email: ');
  const parsed=jobSchema.safeParse({date,start,end,tractor,trailer,mrn,country,phone,email});
  if(!parsed.success)throw new Error(`Перевірте поля: ${parsed.error.issues.map(i=>`${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return parsed.data;
}
async function obtainJob():Promise<Job> {
  const index=process.argv.indexOf('--load');
  if(index>=0){const path=process.argv[index+1];if(!path)throw new Error('Вкажіть шлях після --load.');return loadJob(path,await password('Пароль зашифрованого завдання: '));}
  return enterJob();
}
async function waitForReview(page:Page,job:Job,slot:Slot):Promise<'DONE'|'LOST'|'CLOSED'> {
  const review=new AbortController();
  const onStop=()=>review.abort();controller.signal.addEventListener('abort',onStop,{once:true});
  const answer=rl.question('Натисніть Enter у терміналі, щоб завершити перегляд: ',{signal:review.signal}).then(()=>true).catch(()=>false);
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
  console.log('Booking CLI — безпечна підготовка форми. Бронювання й надсилання коду вимкнені.');
  const job=await obtainJob();validateTiming(job,new Date());
  console.log('\nФіксовані значення: Hamzabeyli; з вантажем; T1 (1); Çadırlı (5); YABANCI (2); телефон UA (+380); підтвердження через email.');
  if((await ask('Підтверджуєте, що вони відповідають вашим документам і автомобілю? (так/ні): ')).toLowerCase()!=='так') {console.log('Завдання скасовано.');return;}
  if(!process.argv.includes('--load') && (await ask('Зберегти завдання локально у зашифрованому файлі? (так/ні): ')).toLowerCase()==='так') {
    const p=await password('Пароль шифрування (щонайменше 12 символів): '),confirm=await password('Повторіть пароль: ');
    if(p!==confirm)throw new Error('Паролі не збігаються; файл не створено.');
    const path=await saveJob(job,p);console.log(`Зашифроване завдання збережено: ${path}`);
  }
  console.log('Перевірка приблизно раз на 60 секунд. Якщо одночасно працює Telegram-монітор, його запити додаються до загальної частоти.');
  while(!controller.signal.aborted) {
    const result=await checkAvailability(job,controller.signal);
    if(result.kind==='STOP'){console.log(result.reason);return;}
    if(result.kind==='RETRY'){console.log(`${result.reason} Наступна перевірка не раніше ніж через ${Math.ceil(result.delayMs/1000)} с.`);await wait(result.delayMs);continue;}
    if(result.kind==='WAITING_DATE'){console.log('Дата ще поза календарним вікном; очікуємо її відкриття.');await wait(60000);continue;}
    if(result.kind==='NO_SLOT'){console.log('Відповідного підтвердженого інтервалу немає; повторимо перевірку.');await wait(60000);continue;}
    const slot=result.slot;
    console.log(`Знайдено ${job.date} ${slot.baslangic}–${slot.bitis}. Відкриваємо видимий браузер для підготовки форми.`);
    const browser=await createBrowser();
    let nextDelay=60000;
    try {
      const response=await browser.page.goto(SITE_URL,{waitUntil:'domcontentloaded',timeout:30000});
      if(!response?.ok())throw new Error('Сторінка недоступна або її захищено.');
      console.log('Якщо сторінка просить перевірку, виконайте її самостійно у браузері. Безпечний режим блокує усі POST-запити.');
      await browser.page.locator('#gunSekmeleri').waitFor({state:'visible',timeout:120000});
      const prepared=await prepareForm(browser.page,job,slot);
      if(prepared==='DATE_UNAVAILABLE') {console.log('Дати ще немає в календарі сайту; повертаємося до очікування.');}
      else if(prepared==='SLOT_UNAVAILABLE' || !selectSlot(job,[slot],new Date())) {console.log('Інтервал більше недоступний; повертаємося до перевірки.');}
      else {
        const checked=await verifySelected(job,slot,controller.signal);
        if(checked.kind==='STOP'){console.log(checked.reason);return;}
        if(checked.kind==='RETRY'){nextDelay=checked.delayMs;console.log(`${checked.reason} Наступна перевірка не раніше ніж через ${Math.ceil(nextDelay/1000)} с.`);}
        else if(checked.kind!=='AVAILABLE' || !await stillSelected(browser.page,job,slot))console.log('Інтервал більше недоступний; повертаємося до перевірки.');
        else {
        const turnstile=await turnstileState(browser.page);
        console.log(turnstile==='RESPONSE_PRESENT'?'Браузер отримав відповідь Turnstile; серверна перевірка не виконувалася.':turnstile==='PRESENT'?'Віджет Turnstile присутній, відповіді ще немає; за потреби взаємодійте з ним самостійно.':'Віджет Turnstile не видно; стан перевірки невідомий.');
        console.log('Форму підготовлено. Перевірте дані та попередження у браузері. Кнопку надсилання й підтвердження митного пункту не натиснуто; усі POST-запити блокуються.');
        const review=await waitForReview(browser.page,job,slot);
        if(review==='DONE'||review==='CLOSED')return;
        console.log('Вибраний інтервал зник або став неактуальним; повертаємося до перевірки.');
        }
      }
    } catch(e) {
      if(controller.signal.aborted)throw e;
      // Playwright exceptions can contain personal field values; do not log them.
      console.error('Не вдалося безпечно підготувати або перевірити форму. Перевірте стан сайту, браузера і захисту.');return;
    } finally {await browser.close();}
    await wait(nextDelay);
  }
}
main().catch(e=>{if(!controller.signal.aborted){console.error(e instanceof Error && !/playwright|locator|browser|page/i.test(e.message)?e.message:'Помилка підготовки. Перевірте налаштування та наявність браузера Playwright.');process.exitCode=1;}else console.log('\nЗупинено.');}).finally(()=>{rl.close();process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);});
