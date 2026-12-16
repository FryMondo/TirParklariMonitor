import { openRequestState } from '../src/request-state.js';

const store = openRequestState();
try {
  const pause = store.load();
  if (!pause) {
    console.log('Активної паузи або зупинки немає.');
  } else {
    store.save(undefined);
    console.log('Збережену паузу моніторингу очищено.');
  }
} finally {
  store.close();
}
