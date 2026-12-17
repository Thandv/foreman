// scripts/process-group.ts: what verify-under-load's stop() uses so that no burner or suite process outlives it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnGroup, killGroup } from '../scripts/process-group.ts';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A leader that starts a grandchild (a `sleep`) and prints its pid, like verify.sh starting the suite. */
async function leaderWithGrandchild(): Promise<{ leader: ReturnType<typeof spawnGroup>; grandchild: number }> {
  const leader = spawnGroup('sh', ['-c', 'sleep 300 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const grandchild = await new Promise<number>((resolve, reject) => {
    leader.stdout!.once('data', (c: Buffer) => resolve(Number(c.toString().trim())));
    leader.once('error', reject);
  });
  assert.ok(Number.isInteger(grandchild) && grandchild > 0, 'the grandchild pid was read');
  return { leader, grandchild };
}

test('killGroup ends the leader and the processes it started: no grandchild survives', async () => {
  const { leader, grandchild } = await leaderWithGrandchild();
  assert.ok(alive(grandchild), 'the grandchild runs before the kill');
  const closed = new Promise((r) => leader.once('exit', r));
  killGroup(leader);
  await closed;
  for (let i = 0; i < 200 && alive(grandchild); i++) await sleep(10);
  assert.equal(alive(grandchild), false, 'the grandchild is gone');
});

test('killGroup on a child that never started, or that is already gone, does nothing and does not throw', async () => {
  const none = spawnGroup('/nonexistent-binary-for-test', [], { stdio: 'ignore' });
  none.on('error', () => {});
  killGroup(none);
  const done = spawnGroup('true', [], { stdio: 'ignore' });
  await new Promise((r) => done.once('close', r));
  killGroup(done);
});

/** Replace process.kill for one call of `fn`, recording every (pid, signal) it is asked for. */
function withKill<T>(impl: (pid: number) => true, fn: () => T): { calls: Array<[number, unknown]>; result: T } {
  const calls: Array<[number, unknown]> = [];
  const real = process.kill;
  process.kill = ((pid: number, sig?: string | number) => {
    calls.push([pid, sig]);
    return impl(pid);
  }) as typeof process.kill;
  try {
    return { calls, result: fn() };
  } finally {
    process.kill = real;
  }
}
const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

test('killGroup still signals the group of a leader that has exited, until a signal returns ESRCH; then it stops', async () => {
  const done = spawnGroup('true', [], { stdio: 'ignore' });
  await new Promise((r) => done.once('close', r));
  const first = withKill(() => true, () => killGroup(done));
  assert.deepEqual(first.calls, [[-done.pid!, 'SIGKILL']], 'a live member may remain, so the group is signalled');
  const second = withKill(() => { throw errno('ESRCH'); }, () => killGroup(done));
  assert.equal(second.calls.length, 1, 'the group is still tried until it reports ESRCH');
  const third = withKill(() => true, () => killGroup(done));
  assert.deepEqual(third.calls, [], 'after ESRCH the group is gone and is never signalled again');
});

test('killGroup ends a grandchild that keeps running after its leader has exited', async () => {
  const leader = spawnGroup('sh', ['-c', 'sleep 300 & echo $!'], { stdio: ['ignore', 'pipe', 'ignore'] });
  // The grandchild holds the pipe open, so wait for the pid line and for 'exit', not 'close'.
  const gotPid = new Promise<number>((r) => leader.stdout!.once('data', (c: Buffer) => r(Number(c.toString().trim()))));
  await new Promise((r) => leader.once('exit', r));
  const grandchild = await gotPid;
  try {
    assert.ok(Number.isInteger(grandchild) && grandchild > 0);
    assert.ok(alive(grandchild), 'the grandchild outlives the leader');
    killGroup(leader);
    for (let i = 0; i < 200 && alive(grandchild); i++) await sleep(10);
    assert.equal(alive(grandchild), false, 'the orphaned member is reached');
  } finally {
    if (alive(grandchild)) process.kill(grandchild, 'SIGKILL');
  }
});

test('killGroup treats ESRCH as already gone and does not throw', async () => {
  const { leader } = await leaderWithGrandchild();
  try {
    const { calls } = withKill(() => { throw errno('ESRCH'); }, () => killGroup(leader));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]![0], -leader.pid!);
  } finally {
    // killGroup now treats the mocked ESRCH as the end of this group, so end the real one directly.
    process.kill(-leader.pid!, 'SIGKILL');
  }
});

test('killGroup surfaces an error other than ESRCH, such as EPERM', async () => {
  const { leader } = await leaderWithGrandchild();
  try {
    assert.throws(() => withKill(() => { throw errno('EPERM'); }, () => killGroup(leader)), { code: 'EPERM' });
  } finally {
    killGroup(leader);
  }
});
