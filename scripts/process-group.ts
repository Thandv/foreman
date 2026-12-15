// Child processes that lead their own process group, and a kill that takes the whole group: a bare child.kill() leaves
// whatever the child itself started (verify's suite, a burner's helpers) running.
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/** Start a child as the leader of a new process group, so `killGroup` can reach its descendants. */
export function spawnGroup(cmd: string, args: string[], opts: SpawnOptions = {}): ChildProcess {
  return spawn(cmd, args, { ...opts, detached: true });
}

/** Signal the child's whole process group. Only a positive pid of a child we spawned is ever signalled. */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  const pid = child.pid;
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}
