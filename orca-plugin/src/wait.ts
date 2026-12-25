// Waiting in the Conductor panel (jhancarlosmj/conductor#3) and its worker without a timer or a listener outliving the wait.

/** Resolves after `ms`, or as soon as `signal` aborts, whichever comes first. */
export const wait = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
