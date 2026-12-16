import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store } from '../../src/queue.ts';
import { Scheduler, type SchedulerOptions } from '../../src/scheduler.ts';
import { Broker } from '../../src/budget.ts';
import { releaseOnAbort } from './releaseOnAbort.ts';

export const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
export const git = (dir: string, args: string[], input?: string): string =>
  execFileSync('git', args, { cwd: dir, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'ignore'] }).trim();

export function fixtureRepo(): string {
  const dir = tmp('foreman-gateenv-r1-repo-');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'src.txt'), 'base\n');
  fs.writeFileSync(path.join(dir, 'test', 'a.test.js'), '// a\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'base']);
  return dir;
}

export interface Rig { store: Store; sched: Scheduler; repo: string; scratch: string; reviews: () => number; done: () => Promise<void> }

/**
 * A scheduler whose reviewer is a stub: its first answer is provisional when `provisionalFirst`, every other a plain pass.
 * With `signal` (a test's `t.signal`), done() also runs when the signal aborts: node:test aborts it at the test's
 * timeout but leaves the body awaiting, so the body's own `finally { r.done() }` never runs and the scheduler's timer
 * and its worker's pipes would keep the file's process alive.
 */
export function rig(opts: SchedulerOptions & { provisionalFirst?: boolean; signal?: AbortSignal } = {}): Rig {
  const repo = fixtureRepo();
  const scratch = tmp('foreman-gateenv-r1-');
  const store = new Store(':memory:');
  let reviews = 0;
  let released: Promise<void> | null = null; // done() is safe twice: the body's finally and an abort may both call it
  const { provisionalFirst, signal, ...rest } = opts;
  const sched = new Scheduler(store, {
    tickMs: 5,
    maxWorkers: 1,
    broker: new Broker(store, { guardResidency: false, fitsFn: async () => true }),
    verify: async ({ task, runId }) => {
      reviews++;
      return store.addVerdict({ runId, taskId: task.id, verdict: 'pass', disagreement: false, council: [], provisional: Boolean(provisionalFirst) && reviews === 1 });
    },
    ...rest,
  });
  const done = (): Promise<void> => (released ??= (async () => {
    await sched.stop();
    store.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  })());
  if (signal) releaseOnAbort(signal, done);
  return { store, sched, repo, scratch, reviews: () => reviews, done };
}
