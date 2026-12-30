// Coalescing of repeated requests for the same asynchronous read (the hub state).
//
// One run at a time. A request made while a run is in flight is NOT answered by that run, whose data may
// already be out of date (a `devices` event can arrive while the state is being read): it causes exactly
// one more run after the current one, and any number of such requests share it.

/**
 * @template T
 * @param {() => Promise<T>|T} run the read; may throw or reject
 * @returns {() => Promise<T>} request(): the result of a run that started no earlier than this call
 */
export function coalesce(run) {
  let running = false;
  /** @type {{promise: Promise<T>, resolve: (v: T) => void, reject: (e: unknown) => void}|null} */
  let waiting = null;

  async function go() {
    running = true;
    try {
      return await run();
    } finally {
      running = false;
      if (waiting) {
        const w = waiting;
        waiting = null;
        go().then(w.resolve, w.reject);
      }
    }
  }

  return function request() {
    if (!running) return go();
    if (!waiting) {
      /** @type {any} */
      const w = {};
      w.promise = new Promise((resolve, reject) => { w.resolve = resolve; w.reject = reject; });
      waiting = w;
    }
    return waiting.promise;
  };
}
