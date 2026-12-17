function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

async function mapLimit(items, limit, fn, {signal, onFirstError} = {}) {
  if (!items.length) return [];
  const cap = Math.max(1, Math.min(Number(limit) || 1, items.length));
  const results = new Array(items.length);
  let next = 0, failed = false, firstError;
  async function fail(error) {
    if (failed) return;
    failed = true;
    firstError = error;
    await onFirstError?.(error);
  }
  const workers = Array.from({ length: cap }, async () => {
    while (!failed && next < items.length) {
      try {
        if (signal?.aborted) throw abortError(signal);
        const current = next++;
        results[current] = await fn(items[current], current);
      } catch (error) {
        await fail(error);
      }
    }
  });
  await Promise.allSettled(workers);
  if (failed) throw firstError;
  if (signal?.aborted) throw abortError(signal);
  return results;
}

function createSemaphore(limit) {
  const max = Math.max(1, Number(limit) || 1);
  let active = 0;
  const queue = [];

  function release() {
    active--;
    while (queue.length && active < max) {
      const waiter = queue.shift();
      if (waiter.done) continue;
      waiter.done = true;
      if (waiter.signal) waiter.signal.removeEventListener('abort', waiter.onAbort);
      active++;
      waiter.resolve(makeRelease());
      return;
    }
  }

  function makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  }

  function acquire(signal) {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (active < max) {
      active++;
      return Promise.resolve(makeRelease());
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, done: false, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          if (waiter.done) return;
          waiter.done = true;
          const index = queue.indexOf(waiter);
          if (index >= 0) queue.splice(index, 1);
          reject(abortError(signal));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      queue.push(waiter);
    });
  }

  async function run(fn, signal) {
    const done = await acquire(signal);
    try {
      if (signal?.aborted) throw abortError(signal);
      return await fn();
    } finally {
      done();
    }
  }

  return { acquire, run };
}

module.exports = { mapLimit, createSemaphore };


// Producers await each page. Drain small windows completely, including on
// failure, so a later page with the same ID always sees its committed state.
async function archivePages(items,worker,{signal,onSize}={}){
  const active=new Set();
  for(let i=0;i<items.length;i+=8){
    await mapLimit(items.slice(i,i+8),4,async item=>{
      const task=Promise.resolve().then(()=>worker(item));
      active.add(task);
      onSize?.(active.size);
      try{await task;}finally{active.delete(task);}
    },{signal});
  }
}
const countFields=['added','skipped','versions','upgraded','failed','limited'];
function replacePostStats(key,next,stats,totals){
  const previous=stats.get(key);
  for(const field of countFields)totals[field]+=(next[field]||0)-(previous?.[field]||0);
  stats.set(key,next);
}
module.exports.archivePages=archivePages;
module.exports.replacePostStats=replacePostStats;
