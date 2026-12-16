// Run as a process by test/gate-env-timeout-and-nothing-to-change-holds.test.ts, never by the suite's glob: a test
// built on the same rig() as that file's, whose worker outlives the test's own timeout. With FIXTURE_RELEASE=1 it is
// built the way the line-330 test is (rig({ signal: t.signal })); without it, it has only the `finally` a cancelled
// test never reaches. It prints "released" once its done() has settled.
import '../env.ts';
import test from 'node:test';
import { rig } from './schedRig.ts';

test('a test cancelled at its timeout while a worker runs', { timeout: 1500 }, async (t) => {
  const r = rig(process.env['FIXTURE_RELEASE'] === '1' ? { signal: t.signal } : {});
  try {
    r.store.addTask({ title: 'outlives the test', prompt: 'sleep 600', kind: 'general', runner: 'shell' });
    await r.sched.drain(600_000);
  } finally {
    await r.done();
    process.stdout.write('released\n');
  }
});
