import { openRequestState } from '../src/request-state.js';

const store = openRequestState();
try {
  const pause = store.load();
  if (!pause) {
    console.log('No active pause or suspension found.');
  } else {
    store.save(undefined);
    console.log('Saved monitoring pause cleared.');
  }
} finally {
  store.close();
}
