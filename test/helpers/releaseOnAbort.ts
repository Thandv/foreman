/**
 * Runs `release` once when `signal` aborts. node:test aborts a test's `t.signal` when the test times out or is
 * cancelled, but the test body is still awaiting whatever it was awaiting: its `finally` never runs, so a scheduler
 * it started keeps its worker's stdout/stderr pipes (and its tick timer) open and the file's process never exits.
 * `release` must be safe to call more than once (the body's own `finally` may call it too).
 */
export function releaseOnAbort(signal: AbortSignal, release: () => Promise<void>): void {
  const run = (): void => { void release().catch(() => {}); };
  if (signal.aborted) run();
  else signal.addEventListener('abort', run, { once: true });
}
