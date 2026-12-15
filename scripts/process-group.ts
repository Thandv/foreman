// Child processes that lead their own process group, and a kill that takes the whole group: a bare child.kill() leaves
// whatever the child itself started (verify's suite, a burner's helpers) running.
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/** Start a child as the leader of a new process group, so `killGroup` can reach its descendants. */
export function spawnGroup(cmd: string, args: string[], opts: SpawnOptions = {}): ChildProcess {
  return spawn(cmd, args, { ...opts, detached: true });
}

/**
 * Signal the child's whole process group. Only a positive pid of a child we spawned is ever signalled.
 *
 * Once the leader has exited its pgid may be reused by an unrelated group, so a leader that has exited is not
 * signalled (child.kill() skips exited children for the same reason). The cost: anything the leader left running
 * after it exited is not reached; stop() kills while the leader is still alive.
 * ESRCH (the group is gone) is silent; any other error, such as EPERM, is thrown to the caller.
 */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  const pid = child.pid;
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-pid, signal);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
  }
}
