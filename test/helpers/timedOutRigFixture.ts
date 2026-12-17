// Run as a process by test/gate-env-timeout-and-nothing-to-change-holds.test.ts, never by the suite's glob: a test
// built on the same rig() as that file's, whose worker outlives the test's own timeout. With FIXTURE_RELEASE=1 it is
// built the way the line-330 test is (rig({}, t)); without it, it has only the `finally` a cancelled
// test never reaches. It prints "released" once its done() has settled.
import '../env.ts';
import test from 'node:test';
import { rig } from './schedRig.ts';

test('a test cancelled at its timeout while a worker runs', { timeout: 6000 }, async (t) => {
  const r = rig({}, process.env['FIXTURE_RELEASE'] === '1' ? t : undefined);
  try {
    // The worker leads its own process group, so the parent's group kill misses it: it writes its pid for the parent.
    const pidFile = process.env['FIXTURE_PIDFILE']!;
    r.store.addTask({ title: 'outlives the test', prompt: `echo $$ > '${pidFile}'; exec sleep 300`, kind: 'general', runner: 'shell' });
    await r.sched.drain(600_000);
  } finally {
    await r.done();
    process.stdout.write('released\n');
  }
});
