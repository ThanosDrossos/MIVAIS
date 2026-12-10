/** How long a job may hold up the ones after it. */
const MAX_WAIT_MS = 5000;

/**
 * Returns a function that runs jobs one after the other, in the order they are passed. A job that
 * fails does not stop the ones after it, and one that takes longer than `maxWaitMs` goes on by
 * itself while the next one starts, so that a request without an answer cannot block the rest.
 */
export function inOrder(maxWaitMs = MAX_WAIT_MS): (job: () => Promise<void>) => void {
  let last: Promise<void> = Promise.resolve();
  return (job) => {
    last = last.then(
      () =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, maxWaitMs);
          job()
            .catch(() => {})
            .finally(() => {
              clearTimeout(timer);
              resolve();
            });
        }),
    );
  };
}
