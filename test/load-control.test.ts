// scripts/load-control.ts: stop() must leave no burner, verify child or grandchild of either alive.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLoadControl } from '../scripts/load-control.ts';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A stand-in that starts a grandchild `sleep` and appends its own pid and the grandchild's to `file`. */
const standIn = (file: string): { cmd: string; args: string[] } => ({
  cmd: 'sh',
  args: ['-c', `sleep 300 & echo $$ $! >> '${file}'; wait`],
});

async function pidsFrom(file: string, lines: number): Promise<number[]> {
  for (let i = 0; i < 500; i++) {
    const got = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
    if (got.length >= lines) return got.flatMap((l) => l.split(' ').map(Number));
    await sleep(10);
  }
  throw new Error('stand-ins did not start');
}

async function allGone(pids: number[]): Promise<boolean> {
  for (let i = 0; i < 300 && pids.some(alive); i++) await sleep(10);
  return !pids.some(alive);
}

/** Cleanup that holds whatever the outcome: SIGKILL every recorded pid that is still alive. */
function reap(...files: string[]): void {
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    for (const pid of fs.readFileSync(f, 'utf8').split(/\s+/).map(Number)) {
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    }
  }
}

test('stop() ends every burner and the verify child, and what each of them started', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-control-'));
  const bfile = path.join(dir, 'burners');
  const vfile = path.join(dir, 'verify');
  const logs: string[] = [];
  const ctl = createLoadControl(standIn(bfile), standIn(vfile), (l) => logs.push(l));
  try {
    ctl.spawnBurners(2);
    ctl.spawnVerify({ stdio: 'ignore' });
    const pids = [...(await pidsFrom(bfile, 2)), ...(await pidsFrom(vfile, 1))];
    assert.equal(pids.length, 6);
    assert.ok(pids.every(alive), 'every stand-in runs before stop');
    ctl.stop('test');
    assert.equal(await allGone(pids), true, 'no stand-in pid is alive after stop');
    assert.equal(ctl.running.length, 0);
    assert.equal(ctl.stopped, true);
    assert.deepEqual(logs, ['verify-under-load: STOP (test)']);
  } finally {
    ctl.stop('cleanup');
    reap(bfile, vfile);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stop() logs a kill error other than ESRCH, and still stops the remaining burners and the verify child', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-control-'));
  const bfile = path.join(dir, 'burners');
  const vfile = path.join(dir, 'verify');
  const logs: string[] = [];
  const ctl = createLoadControl(standIn(bfile), standIn(vfile), (l) => logs.push(l));
  const real = process.kill;
  let first = 0; // the first burner's negated pgid, once known
  try {
    ctl.spawnBurners(2);
    ctl.spawnVerify({ stdio: 'ignore' });
    const pids = [...(await pidsFrom(bfile, 2)), ...(await pidsFrom(vfile, 1))];
    first = -ctl.running[0]!.pid!;
    process.kill = ((pid: number, sig?: string | number) => {
      if (pid === first) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      return real(pid, sig);
    }) as typeof process.kill;
    ctl.stop('test');
    process.kill = real;
    assert.equal(logs.length, 2);
    assert.match(logs[1]!, /EPERM/);
    real(first, 'SIGKILL'); // the stub kept the first burner's group alive; end it here
    assert.equal(await allGone(pids), true, 'every other stand-in is gone too');
  } finally {
    process.kill = real;
    ctl.stop('cleanup');
    // The stub kept the first group alive and stop() already emptied `running`, so end it here even if an assertion failed.
    if (first < 0) {
      try {
        real(first, 'SIGKILL');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stop() still ends a grandchild whose burner leader already exited', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-control-'));
  const bfile = path.join(dir, 'burners');
  // The shell records its pid and the grandchild's, then exits, leaving the sleep running in the group.
  const orphaning = { cmd: 'sh', args: ['-c', `sleep 300 & echo $$ $! >> '${bfile}'`] };
  const ctl = createLoadControl(orphaning, standIn(path.join(dir, 'unused')), () => {});
  try {
    ctl.spawnBurners(1);
    const [, grandchild] = await pidsFrom(bfile, 1);
    const leader = ctl.running[0]!;
    for (let i = 0; i < 500 && leader.exitCode === null && leader.signalCode === null; i++) await sleep(10);
    assert.notEqual(leader.exitCode, null, 'the leader has exited');
    assert.ok(alive(grandchild!), 'the orphaned grandchild still runs');
    ctl.stop('test');
    assert.equal(await allGone([grandchild!]), true, 'stop() reached the orphan');
  } finally {
    ctl.stop('cleanup');
    reap(bfile);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stop() with no verify child running still ends the burners and their grandchildren', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-control-'));
  const bfile = path.join(dir, 'burners');
  const ctl = createLoadControl(standIn(bfile), standIn(path.join(dir, 'unused')), () => {});
  try {
    ctl.spawnBurners(1);
    const pids = await pidsFrom(bfile, 1);
    ctl.stop('test');
    assert.equal(await allGone(pids), true);
  } finally {
    ctl.stop('cleanup');
    reap(bfile);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
