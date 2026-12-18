import {validDate} from '../core.js';
export function dateRange(input:string):[string,string] {
  const trimmed = input.trim();
  if (!trimmed) throw Error('Date is required. Use YYYY-MM-DD or DD.MM.YYYY (or start..end).');
  const parts=trimmed.split(/\s*\.\.\s*/).map(s=>s.replace(/^(\d{2})\.(\d{2})\.(\d{4})$/,'$3-$2-$1'));
  if(parts.length>2)throw Error('Expected a single date or a range of two dates separated by "..".');
  const [first,last=first]=parts;
  if(!validDate(first))throw Error(`Invalid start date "${parts[0]}". Use YYYY-MM-DD or DD.MM.YYYY.`);
  if(!validDate(last))throw Error(`Invalid end date "${parts[1] ?? ''}". Use YYYY-MM-DD or DD.MM.YYYY.`);
  if(first>last)throw Error(`Start date (${first}) cannot be after end date (${last}).`);
  return [first,last];
}
export function nextDate(window:string[],range:[string,string],previous:string){
  const dates=window.filter(d=>d>=range[0] && d<=range[1]);
  return dates.find(d=>d>previous)??dates[0];
}
// One deadline for the whole date range, measured from completion of the last lookup.
export class RangeSchedule {
  private previous='';
  private due=0;
  constructor(readonly range:[string,string],readonly interval:number,private now=()=>performance.now()){}
  get waitMs(){return Math.max(0,Math.ceil(this.due-this.now()));}
  take(window:string[]){
    if(this.waitMs)return;
    const date=nextDate(window,this.range,this.previous);
    if(date)this.previous=date;
    return date;
  }
  complete(minWait=0){this.due=this.now()+Math.max(this.interval,minWait);}
}
export function challengeFailure(source:string,text:string){
  try{if(new URL(source).hostname!=='challenges.cloudflare.com')return;}catch{return;}
  if(!/turnstile/i.test(text)||!/error|fail/i.test(text))return;
  return text.match(/(?:error(?:\s+code)?|code)\s*[:=]?\s*(\d{6})\b/i)?.[1]??'unknown';
}
export function challengeTextFailure(text: string): string | undefined {
  if (!/(?:turnstile|cloudflare|captcha_failed|захисн.{0,12}перевірк)/i.test(text)) return;
  return (
    text.match(
      /(?:код[:\s]+|error(?:\s+code)?[:=\s]+|code[:=\s]+)?(\d{6}|captcha_failed|invalid-input-response|timeout-or-duplicate|missing-input-response|action-mismatch|siteverify-[a-z0-9-]+)\b/i,
    )?.[1] ?? 'unknown'
  );
}
