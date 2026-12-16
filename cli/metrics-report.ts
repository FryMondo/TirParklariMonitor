import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {summarize} from '../src/metrics.js';
const groups=new Map<string,number[]>();
for await(const line of createInterface({input:createReadStream(process.argv[2]??'logs/monitor.log',{encoding:'utf8'})})){
  const match=line.match(/ metric (\{.*\})$/);if(!match)continue;
  try{const {name,ms}=JSON.parse(match[1]);if(typeof name!=='string'||!Number.isFinite(ms))continue;
    const samples=groups.get(name)??[];samples.push(ms);groups.set(name,samples);
  }catch{/* Ignore interrupted trailing writes. */}
}
console.table([...groups].map(([name,samples])=>({name,...summarize(samples)})));
