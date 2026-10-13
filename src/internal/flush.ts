interface Flushable {
  flush?: ((...args: never[]) => unknown) | undefined;
}

/** Settles callback-, promise- and synchronous flush implementations without rejecting. */
export function flushClient(
  client: Flushable | null | undefined,
  onError: (error: unknown) => void,
  // Off for the span exporter, which never settled a zero-arity sync flush; kept behaviour-identical.
  settleSynchronous = false,
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      if (error) onError(error);
      resolve();
    };
    if (typeof client?.flush !== 'function') return done();
    try {
      const result = (client.flush as (callback: (error?: unknown) => void) => unknown)(done);
      // rudder-sdk-node returns a promise and also calls the callback; either settles us.
      if (result && typeof (result as PromiseLike<unknown>).then === 'function')
        (result as PromiseLike<unknown>).then(() => done(), done);
      else if (settleSynchronous && client.flush.length === 0) done();
    } catch (error) {
      done(error);
    }
  });
}
