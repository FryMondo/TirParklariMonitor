import { bookingPageUrl } from './config.js';

export function notice(env: NodeJS.ProcessEnv = process.env): string {
  return '\nHamzabeyli · Місце не зарезервоване. Доступність може змінитися.\n' + bookingPageUrl(env);
}
export function metric(name:string,ms:number){return 'metric '+JSON.stringify({name,ms:Number(ms.toFixed(3))});}
export function localSignal(log:(line:string)=>void){
  if(!['true','1'].includes(process.env.LOCAL_SOUND??''))return;
  const start=performance.now();process.stdout.write('\x07');log(metric('local_notification_ms',performance.now()-start));
}
export function summarize(samples:number[]){
  const sorted=[...samples].sort((a,b)=>a-b);
  if(!sorted.length)return {count:0};
  const percentile=(q:number)=>sorted[Math.ceil(q*sorted.length)-1];
  return {count:sorted.length,min:sorted[0],max:sorted.at(-1),mean:sorted.reduce((a,b)=>a+b,0)/sorted.length,p50:percentile(.5),p95:percentile(.95)};
}
