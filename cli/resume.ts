import {openRequestState} from '../src/request-state.js';
import {createInterface} from 'node:readline/promises';
const store=openRequestState(),rl=createInterface({input:process.stdin,output:process.stdout});
try{
  const pause=store.load();
  if(!pause?.stopped)console.log('Активної ручної зупинки немає.');
  else if(Date.now()<pause.until)console.log('Обов’язкова пауза до',new Date(pause.until).toISOString());
  else if(await rl.question('Після уточнення умов сервісу введіть ВІДНОВИТИ: ')==='ВІДНОВИТИ'){
    store.save({...pause,stopped:false});console.log('Дозволено контрольний probe при наступному запуску.');
  }
}finally{rl.close();store.close();}
