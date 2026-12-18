const RealDate = Date;
const instant = '2026-11-04T09:00:00.000Z';
const start = RealDate.now();
const time = () => new RealDate(instant).valueOf() + RealDate.now() - start;
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [time()])); }
  static now() { return time(); }
};
let requests=0;
globalThis.fetch = async (_url, options) => {
  if (!_url.endsWith('gun=2026-11-04')) throw new Error('Unexpected request date');
  requests++;
  if (requests===3) { process.emit('SIGINT'); throw new DOMException('Aborted','AbortError'); }
  if (options.signal.aborted) throw new DOMException('Aborted','AbortError');
  const count=requests===1?2:4;
  const label = minute => `${String(Math.floor(minute/60)).padStart(2,'0')}:${String(minute%60).padStart(2,'0')}`;
  const dilimler = Array.from({length:48},(_,i)=>{
    const minute=i*30, available=minute===1020;
    return {baslangicDakika:minute,baslangic:label(minute),bitis:label(minute+30),kapasite:17,kalan:available?count:0,acik:available,kapali:false};
  });
  return new Response(JSON.stringify({gun:'2026-11-04',dilimDakika:30,gunKapasite:816,gunKalan:count,gunAlinabilir:count,sunucuZamani:instant,dilimler}),{status:200,headers:{'content-type':'application/json'}});
};
