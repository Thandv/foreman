// Runs `scripts/verify.sh` a number of times in a row with busy-loop burners alongside, to show the suite does not
// depend on an idle machine. Bounded on purpose: at most MAX_BURNERS burners, each under `nice -n 15`, started at the
// beginning of every round once the 1-minute load average is under LOAD_START, and killed if it goes over LOAD_STOP
// (verify is left to finish). Each round is reported as loaded (burners ran to its end) or unloaded (shed early),
// with the seconds the burners ran, so a shed round never reads as a loaded pass.
//
//   node scripts/verify-under-load.ts [burners=4] [rounds=2]
import type { ChildProcess } from 'node:child_process';
import os from 'node:os';
import { killGroup, spawnGroup } from './process-group.ts';

const MAX_BURNERS = 4;
const LOAD_STOP = 16;
const LOAD_START = 6;

const burners = Math.max(0, Math.min(MAX_BURNERS, Number(process.argv[2] ?? MAX_BURNERS) || 0));
const rounds = Math.max(1, Math.min(5, Number(process.argv[3] ?? 2) || 2));

const running: ChildProcess[] = [];
let child: ChildProcess | null = null;
let stopped = false;
let shedAt: number | null = null;

const load = (): string => os.loadavg()[0]!.toFixed(1);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function killBurners(): void {
  for (const b of running) killGroup(b);
  running.length = 0;
}
function stop(why: string): void {
  if (stopped) return;
  stopped = true;
  console.log(`verify-under-load: STOP (${why})`);
  killBurners();
  if (child) killGroup(child, 'SIGTERM');
}
process.on('exit', killBurners);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => { stop(sig); });

const watch = setInterval(() => {
  // The suite alone can take the load average over the stop on a shared machine: the burners go, verify is left to finish.
  if (os.loadavg()[0]! > LOAD_STOP && running.length > 0) {
    shedAt = Date.now();
    killBurners();
    console.log(`verify-under-load: burners SHED (1-minute load average ${load()} is over ${LOAD_STOP})`);
  }
}, 2_000);

/** Wait for the load to settle, then start the burners. False when it did not settle: that round is unloaded. */
async function startBurners(): Promise<boolean> {
  for (let waited = 0; os.loadavg()[0]! > LOAD_START && waited < 900 && !stopped; waited += 5) await sleep(5_000);
  if (os.loadavg()[0]! > LOAD_START || stopped) return false;
  for (let i = 0; i < burners; i++) running.push(spawnGroup('nice', ['-n', '15', 'sh', '-c', 'while :; do :; done'], { stdio: 'ignore' }));
  return burners > 0;
}

console.log(`verify-under-load: up to ${burners} burner(s) under nice -n 15, ${rounds} round(s), burners start under load ${LOAD_START}, shed above ${LOAD_STOP}`);
const summary: string[] = [];
let status = 0;
for (let round = 1; round <= rounds && !stopped; round++) {
  shedAt = null;
  const started = await startBurners();
  const t0 = Date.now();
  const out: string[] = [];
  const code = await new Promise<number>((resolve) => {
    child = spawnGroup('bash', ['scripts/verify.sh'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const keep = (c: Buffer): void => { out.push(...c.toString().split('\n')); if (out.length > 400) out.splice(0, out.length - 400); };
    child.stdout!.on('data', keep);
    child.stderr!.on('data', keep);
    child.on('close', (c) => resolve(c ?? 1));
  });
  child = null;
  const end = Date.now();
  const loadedFor = started ? Math.round(((shedAt ?? end) - t0) / 1000) : 0;
  const total = Math.round((end - t0) / 1000);
  const kind = started && shedAt === null ? 'LOADED' : started ? 'UNLOADED (burners shed)' : 'UNLOADED (burners not started)';
  killBurners();
  const line = `round ${round}: exit ${code}, ${kind}, burners ran ${loadedFor} s of ${total} s, load ${load()}`;
  summary.push(line);
  console.log(`verify-under-load: ${line}`);
  console.log(out.filter((l) => /^(verify:|ℹ (tests|suites|pass|fail|cancelled|skipped|todo))|^✖/.test(l)).join('\n'));
  if (code !== 0) { status = code; break; }
}
clearInterval(watch);
killBurners();
console.log(`verify-under-load: ${stopped ? 'stopped early' : status === 0 ? 'every round passed' : 'a round failed'}`);
for (const l of summary) console.log(`  ${l}`);
process.exit(stopped ? 3 : status);
