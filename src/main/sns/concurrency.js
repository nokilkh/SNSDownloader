function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

async function mapLimit(items, limit, fn) {
  if (!items.length) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: cap }, async () => {
    while (!failed && next < items.length) {
      const current = next++;
      try {
        results[current] = await fn(items[current], current);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  await Promise.all(workers);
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
      return await fn();
    } finally {
      done();
    }
  }

  return { acquire, run };
}

module.exports = { mapLimit, createSemaphore };
