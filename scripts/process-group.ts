// Child processes that lead their own process group, and a kill that takes the whole group: a bare child.kill() leaves
// whatever the child itself started (verify's suite, a burner's helpers) running.
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/** Start a child as the leader of a new process group, so `killGroup` can reach its descendants. */
export function spawnGroup(cmd: string, args: string[], opts: SpawnOptions = {}): ChildProcess {
  return spawn(cmd, args, { ...opts, detached: true });
}

// Children whose group a signal found empty (ESRCH): never signalled again.
const gone = new WeakSet<ChildProcess>();

/**
 * Signal the child's whole process group. Only a positive pid of a child we spawned is ever signalled.
 *
 * The leader exiting does not end the group: orphaned members (a burner's helpers whose shell died) keep it alive,
 * and POSIX does not let its id be reused while any process is still in it, so the group stays signallable after
 * the leader exits, until a signal returns ESRCH. ESRCH marks the group gone and it is not signalled again.
 * ESRCH is silent; any other error, such as EPERM, is thrown to the caller.
 *
 * Residual window: once the last member is gone the id is free, and if an unrelated process group takes it before
 * the first ESRCH, this signals that group. The window opens when libuv reaps the leader (so for a leader that was
 * the only member, from that instant) and Node sets exitCode/signalCode only afterwards, so exitCode cannot close
 * it; a caller should stop its children promptly rather than long after they exit.
 */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  const pid = child.pid;
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
  if (gone.has(child)) return;
  try {
    process.kill(-pid, signal);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
    gone.add(child);
  }
}
