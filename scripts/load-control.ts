// The burner and verify-child management of verify-under-load, apart from its CLI so a test can drive stop() with
// stand-in commands. Every child leads its own process group and is killed as a group.
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { killGroup, spawnGroup } from './process-group.ts';

export interface Cmd {
  cmd: string;
  args: string[];
}

export interface LoadControl {
  readonly running: ChildProcess[];
  readonly child: ChildProcess | null;
  readonly stopped: boolean;
  spawnBurners(n: number): void;
  spawnVerify(opts: SpawnOptions): ChildProcess;
  clearVerify(): void;
  killBurners(): void;
  stop(why: string): void;
}

export function createLoadControl(burner: Cmd, verify: Cmd, log: (line: string) => void = console.log): LoadControl {
  const running: ChildProcess[] = [];
  let child: ChildProcess | null = null;
  let stopped = false;
  // A failed kill (e.g. EPERM) is logged, and the remaining kills still run.
  const kill = (c: ChildProcess, signal?: NodeJS.Signals): void => {
    try {
      killGroup(c, signal);
    } catch (e) {
      log(`verify-under-load: could not signal process group ${c.pid}: ${(e as Error).message} (${(e as NodeJS.ErrnoException).code})`);
    }
  };
  const ctl: LoadControl = {
    running,
    get child() { return child; },
    get stopped() { return stopped; },
    spawnBurners(n) {
      for (let i = 0; i < n; i++) running.push(spawnGroup(burner.cmd, burner.args, { stdio: 'ignore' }));
    },
    spawnVerify(opts) {
      child = spawnGroup(verify.cmd, verify.args, opts);
      return child;
    },
    clearVerify() { child = null; },
    killBurners() {
      for (const b of running) kill(b);
      running.length = 0;
    },
    stop(why) {
      if (stopped) return;
      stopped = true;
      log(`verify-under-load: STOP (${why})`);
      ctl.killBurners();
      if (child) kill(child, 'SIGTERM');
    },
  };
  return ctl;
}
