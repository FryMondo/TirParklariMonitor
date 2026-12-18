import { parse } from 'parse5';
import { getTargetBaseUrl, isReal } from '../config.js';
import { validDate } from '../core.js';
import { HttpError, retryAfter } from '../http.js';
import { extractErrorCode } from '../logger.js';
import { siteUrl } from './constants.js';

type Node={nodeName:string;tagName?:string;attrs?:{name:string;value:string}[];childNodes?:Node[]};
function attr(node:Node,name:string):string|undefined {return node.attrs?.find(a=>a.name===name)?.value;}
function descendants(node:Node):Node[] {return [node,...(node.childNodes??[]).flatMap(descendants)];}
export function calendarDates(html:string):string[] {
  const root=parse(html) as Node, calendars=descendants(root).filter(n=>attr(n,'id')==='gunSekmeleri');
  if(calendars.length!==1)throw new Error('Could not confirm calendar on the page.');
  const days=descendants(calendars[0]).filter(n=>n.tagName==='button' && attr(n,'data-gun')!==undefined).map(n=>attr(n,'data-gun')!);
  if(!days.length || days.some(day=>!validDate(day)) || new Set(days).size!==days.length)throw new Error('Calendar is empty or has an unexpected structure.');
  return days;
}
export async function fetchCalendar(signal:AbortSignal,timeoutMs=10000,client:typeof fetch=fetch):Promise<string[]> {
  let response:Response;
  try {response=await client(siteUrl(),{signal:AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]),headers:{accept:'text/html'}});}
  catch(e){
    if(signal.aborted)throw e;
    const code = extractErrorCode(e);
    const mockHint =
      code === 'ECONNREFUSED' && !isReal()
        ? ` (ECONNREFUSED) - local mock_site at ${getTargetBaseUrl()} is not running. Start it with "npm run mock:site" or "docker compose up -d"`
        : code
          ? ` (${code})`
          : '';
    throw new HttpError(`Failed to fetch calendar${mockHint}.`,0,0,true);
  }
  if(!response.ok)throw new HttpError(`Calendar HTTP ${response.status}`,response.status,retryAfter(response.headers.get('retry-after')),response.status>=500);
  if(!(response.headers.get('content-type')??'').toLowerCase().includes('text/html'))throw new HttpError('Calendar page is not HTML.',403);
  const html=await response.text();if(html.length>2_000_000)throw new Error('Calendar page is too large.');
  return calendarDates(html);
}
