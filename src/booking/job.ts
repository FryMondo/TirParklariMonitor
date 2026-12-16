import { z } from 'zod';
import { validDate, istanbulDate } from '../core.js';
import { clockMinutes, parsePeriod } from '../view.js';
import { classify, type Slot } from '../model.js';

const text = (max:number) => z.string().trim().min(1).max(max).refine(s=>!/[\u0000-\u001f\u007f]/.test(s),'Недопустимий символ');
export const jobSchema=z.object({
  date:z.string().refine(validDate,'Невірна дата YYYY-MM-DD'),
  start:z.string(),end:z.string(),
  tractor:text(20),trailer:text(20),mrn:text(30),
  country:z.literal('UA'),phone:z.string().regex(/^\d{9}$/,'Потрібні 9 цифр українського номера без +380 і початкового 0'),
  email:z.string().trim().max(254).email('Невірна адреса email')
}).superRefine((job,ctx)=>{try{parsePeriod(job.date,`${job.start}-${job.end}`);}catch{ctx.addIssue({code:'custom',path:['start'],message:'Некоректний часовий діапазон'});}});
export type Job=z.infer<typeof jobSchema>;
export function normalizePhone(input:string):string {
  if(!/^[+\d\s()-]+$/.test(input.trim())) throw new Error('Некоректний номер телефону');
  let digits=input.replace(/\D/g,'');
  if(digits.startsWith('380') && digits.length===12)digits=digits.slice(3);
  if(digits.startsWith('0') && digits.length===10)digits=digits.slice(1);
  if(!/^\d{9}$/.test(digits))throw new Error('Введіть 9 цифр номера UA, за потреби з +380 або початковим 0');
  return digits;
}
export function validateTiming(job:Pick<Job,'date'|'start'|'end'>,now:Date):void {
  const today=istanbulDate(now),period=parsePeriod(job.date,`${job.start}-${job.end}`);
  if(job.date<today || (job.date===today && period.end<=clockMinutes(now)))throw new Error('Дата або діапазон уже минули за часом Туреччини.');
}
export function matchingSlots(job:Pick<Job,'date'|'start'|'end'>,slots:Slot[],now:Date):Slot[] {
  const period=parsePeriod(job.date,`${job.start}-${job.end}`),today=istanbulDate(now);
  return slots.filter(s=>{
    const end=s.bitis==='24:00'?1440:Number(s.bitis.slice(0,2))*60+Number(s.bitis.slice(3));
    return classify(s)==='AVAILABLE' && end-s.baslangicDakika===30 && s.baslangicDakika>=period.start && end<=period.end && (job.date>today || (job.date===today && s.baslangicDakika>clockMinutes(now)));
  }).sort((a,b)=>a.baslangicDakika-b.baslangicDakika);
}
export function selectSlot(job:Pick<Job,'date'|'start'|'end'>,slots:Slot[],now:Date):Slot|undefined {
  return matchingSlots(job,slots,now)[0];
}
