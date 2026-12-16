// The one time limit on every daemon-side git process. A git that wedges (a credential prompt, an NFS stall, a hook)
// would otherwise hang its caller forever and be orphaned; past the limit it is killed with SIGKILL and the caller
// rejects with an error naming the subcommand only.

import { spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';

export const DEFAULT_GIT_TIMEOUT_MS = 120_000;

/** FOREMAN_GIT_TIMEOUT_MS, read on each call; empty, non-numeric or non-positive keeps the default. */
export function gitTimeoutMs(): number {
  const raw = process.env['FOREMAN_GIT_TIMEOUT_MS']?.trim();
  if (!raw) return DEFAULT_GIT_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_GIT_TIMEOUT_MS;
}

/**
 * The options every git spawn carries (execFile, execFileSync and spawn all take them). `capMs` keeps a call's own
 * shorter limit: a synchronous lookup holds the event loop for as long as git runs. `explicitMs`, when given, is the
 * limit outright and FOREMAN_GIT_TIMEOUT_MS is not read.
 */
export function gitTimeoutOpts(capMs = Infinity, explicitMs?: number): { timeout: number; killSignal: 'SIGKILL' } {
  const timeout = explicitMs !== undefined && Number.isFinite(explicitMs) && explicitMs > 0
    ? Math.floor(explicitMs)
    : Math.min(capMs, gitTimeoutMs());
  return { timeout, killSignal: 'SIGKILL' };
}

export interface GitGroupOpts {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  encoding?: 'buffer' | BufferEncoding;
  /** Throw the output away (stdio ignored) and settle on the exit status alone. */
  discardOutput?: boolean;
  timeout: number;
  killSignal?: NodeJS.Signals;
}

/** setTimeout fires at once for a delay above this. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Process groups of git calls still running, so a stop can end them. */
const liveGroups = new Set<number>();
let exitHookSet = false;

/** SIGKILL every git process group still running; returns how many. A caller that stops the process may call this. */
export function killLiveGitGroups(): number {
  let n = 0;
  for (const pid of liveGroups) {
    try { process.kill(-pid, 'SIGKILL'); n++; } catch { /* already gone */ }
  }
  liveGroups.clear();
  return n;
}

/**
 * Run git in its own process group and resolve like a promisified execFile ({ stdout, stderr }). On the time limit the
 * whole group is SIGKILLed (hook and helper grandchildren too, which Node's own `timeout` would orphan), and the call
 * rejects at once on its own timer, not when the pipes close: a grandchild may hold them open. The rejection carries
 * killed and signal the way execFile's does, so `gitFailure` maps it to the timeout error.
 */
export function gitInGroup(args: readonly string[], opts: GitGroupOpts & { encoding: 'buffer' }): Promise<{ stdout: Buffer; stderr: Buffer }>;
export function gitInGroup(args: readonly string[], opts: GitGroupOpts): Promise<{ stdout: string; stderr: string }>;
export function gitInGroup(args: readonly string[], opts: GitGroupOpts): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  if (!exitHookSet) {
    exitHookSet = true;
    process.on('exit', () => { killLiveGitGroups(); });
    // A detached group no longer gets the terminal's or the parent's signal, so end the groups on a fatal signal too,
    // then let the default action happen when nothing else listens for it.
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.once(sig, () => {
        killLiveGitGroups();
        if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
      });
    }
  }
  const limit = Math.min(opts.timeout, MAX_TIMER_MS);
  return new Promise((resolve, reject) => {
    // The one git spawn that is not a gitTimeoutOpts call: the limit is the required `timeout` of opts, enforced below.
    const child = spawn('git', [...args], {
      cwd: opts.cwd, env: opts.env, detached: true, stdio: opts.discardOutput ? 'ignore' : ['ignore', 'pipe', 'pipe'],
    });
    const pid = child.pid;
    if (pid !== undefined) liveGroups.add(pid);
    const maxBuffer = opts.maxBuffer ?? 1024 * 1024;
    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    let size = 0;
    let done = false;
    const killGroup = (): void => {
      if (pid === undefined) return;
      try { process.kill(-pid, opts.killSignal ?? 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    };
    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (pid !== undefined) liveGroups.delete(pid);
      fn();
    };
    const timer = setTimeout(() => {
      killGroup();
      finish(() => reject(Object.assign(new Error(`git timed out after ${opts.timeout}ms`), {
        killed: true, signal: 'SIGKILL', code: null, timeoutMs: opts.timeout,
      })));
    }, limit);
    const take = (list: Buffer[]) => (chunk: Buffer): void => {
      if (done) return; // settled: a straggler's output must not signal a pid that may be reused
      size += chunk.length;
      if (size > maxBuffer) {
        killGroup();
        finish(() => reject(Object.assign(new Error('git output exceeded maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })));
        return;
      }
      list.push(chunk);
    };
    child.stdout?.on('data', take(out));
    child.stderr?.on('data', take(errOut));
    child.on('error', (err) => finish(() => reject(err)));
    child.on('close', (code, signal) => finish(() => {
      const enc = opts.encoding ?? 'utf8';
      const conv = (b: Buffer[]): string | Buffer => (enc === 'buffer' ? Buffer.concat(b) : Buffer.concat(b).toString(enc));
      const stdout = conv(out);
      const stderr = conv(errOut);
      if (code === 0) resolve({ stdout, stderr });
      else {
        // Keep git's reason in the message, as execFile does, bounded; the whole stderr stays on err.stderr.
        const excerpt = Buffer.concat(errOut).toString('utf8').trim().slice(0, 500).trim();
        reject(Object.assign(new Error(`git exited with ${code ?? signal}${excerpt ? `: ${excerpt}` : ''}`), { code, signal, stdout, stderr }));
      }
    }));
  });
}

/**
 * The synchronous twin of gitInGroup, for the few lookups that must answer inline (they hold the event loop, so keep
 * `timeout` short). git runs in its own process group with stdin and stderr ignored and stdout returned as text. Node's
 * own spawnSync `timeout` kills git alone, leaving hook and helper grandchildren running; here, on the time limit or
 * on output past maxBuffer, the whole group is SIGKILLed too. It throws like execFileSync: a timeout carries
 * killed and signal (so `gitFailure` maps it), a failing exit carries status.
 */
export function gitSyncInGroup(
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; maxBuffer?: number; timeout: number; killSignal?: NodeJS.Signals },
): string {
  const r = spawnSync('git', [...args], {
    cwd: opts.cwd, env: opts.env, detached: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: opts.maxBuffer ?? 1024 * 1024, ...gitTimeoutOpts(Infinity, opts.timeout),
  } as SpawnSyncOptionsWithStringEncoding); // `detached` works for spawnSync but is missing from its typings
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (r.error && r.pid && (code === 'ETIMEDOUT' || code === 'ENOBUFS')) {
    // git itself is dead by now; its group lives while any member does.
    try { process.kill(-r.pid, opts.killSignal ?? 'SIGKILL'); } catch { /* already gone */ }
  }
  if (r.error) {
    throw code === 'ETIMEDOUT'
      ? Object.assign(r.error, { killed: true, signal: 'SIGKILL', timeoutMs: opts.timeout })
      : r.error;
  }
  if (r.status !== 0) {
    throw Object.assign(new Error(`git exited with ${r.status ?? r.signal}`), { status: r.status, signal: r.signal, stdout: r.stdout });
  }
  return r.stdout;
}

/** The subcommand of a git argv: the first word that is not an option or the value of -c / -C. */
export function gitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-c' || a === '-C') { i++; continue; }
    if (a.startsWith('-')) continue;
    return /^[a-z][a-z0-9-]*$/i.test(a) ? a : 'git';
  }
  return 'git';
}

/** Map an execFile failure: one that came from the time limit becomes an error naming the subcommand only. */
export function gitFailure(err: unknown, args: readonly string[]): unknown {
  const e = err as { killed?: boolean; signal?: unknown; timeoutMs?: unknown } | null;
  if (e && e.killed === true && e.signal === 'SIGKILL') {
    return new Error(`git ${gitSubcommand(args)} timed out after ${typeof e.timeoutMs === 'number' ? e.timeoutMs : gitTimeoutMs()}ms`);
  }
  return err;
}

/** Await a promisified execFile of git, mapping a timeout to gitFailure's error. */
export async function timedGit<T>(run: Promise<T>, args: readonly string[]): Promise<T> {
  try {
    return await run;
  } catch (err) {
    throw gitFailure(err, args);
  }
}
