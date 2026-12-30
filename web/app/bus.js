// A tiny event bus carrying the six server-sent events of the hub stream to any module:
// `sample`, `status`, `procs`, `warning`, `devices`, `views` (payloads as in hub/server/README.md).
// The screen's own handling (store updates) happens in main.js; modules that need more (for
// example the process list wants `procs`) subscribe here: `bus.on('procs', (data) => ...)`.

/** @type {Map<string, Set<(data:any)=>void>>} */
const handlers = new Map();

export const bus = {
  /** @param {string} name @param {(data:any)=>void} fn @returns {()=>void} unsubscribe */
  on(name, fn) {
    if (!handlers.has(name)) handlers.set(name, new Set());
    /** @type {Set<(data:any)=>void>} */ (handlers.get(name)).add(fn);
    return () => handlers.get(name)?.delete(fn);
  },
  /** @param {string} name @param {any} data */
  emit(name, data) {
    for (const fn of [...(handlers.get(name) ?? [])]) {
      try {
        fn(data);
      } catch (err) {
        console.error(`bus handler for ${name} failed`, err);
      }
    }
  },
};
