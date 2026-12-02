/**
 * `node <foreman>/src/verify/testSlot.ts [-- <cmd>]` — the one way a worker
 * session runs project code: its full test suite, and a targeted command (one
 * test file, the typecheck, a project script). Both run through runTests, so
 * under the same OS sandbox as the gate's test stage (security/sandbox.ts).
 * Started with FOREMAN_SLOT_SOCK (a sandboxed worker, FOREMAN_SANDBOX=all) it runs nothing itself: it hands the
 * arguments to the daemon over that socket and prints what comes back (slotServer.ts).
 * The worker may not run them directly: it writes the files they execute (the
 * test file, the package.json script, .npmrc, node_modules/.bin), so a direct
 * `npm run` was any command at all, run as the operator with nothing around it.
 *
 * A targeted command (targetedCommand) runs at once: no slot, no claim on the
 * run's one suite run, nothing saved; its output is printed as it comes, as it
 * was when the worker ran it directly. Only a full suite queues for a slot.
 *
 * slots.ts caps the test commands Foreman spawns, but a worker running
 * `npm run verify` in its own session was invisible to it: a worker's suite ran
 * beside two gate verifies under a cap of 2, at load 64-90. This wrapper asks
 * the running daemon for one of the same slots (POST /api/verify-slot), runs the
 * command in the foreground while it holds it, and exits with the result. The
 * lease is the HTTP connection itself: when this process exits, however it
 * dies, the socket closes and the daemon releases the slot.
 *
 * One suite run per ticket at a time: the wrapper tells the daemon which run it
 * is (FOREMAN_RUN_ID), and the daemon refuses a second request while the first
 * is open — this one then exits 4 without running anything. And nobody runs a
 * suite again to read more of it: the whole output goes to a file
 * (suiteOutput.ts); what is printed is the end, the failing tests last, and a
 * final line naming the file. `--saved` prints the newest saved output of this
 * run and runs nothing.
 *
 * It runs the test-shaped commands (npm test, npm run <script>, node --test,
 * npx tsc), the ticket's own test command (with extra arguments, to run one file), and
 * a test command detected from the project only exactly as detected. That is
 * not "no shell": the command goes to sh, and extra arguments to the ticket's
 * command are as wide as that command's own argument surface — which is why a
 * detected command, which nobody chose for this ticket, takes none.
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { config, daemonUrl } from '../config.ts';
import { installProcessRecorder } from '../runners/freezeInstall.ts';
import { OUTPUT_HEADER, RUN_HEADER, WRAPPER_PID_HEADER } from './slots.ts';
import { outputDir, resultFileFor, savedOutputs, SuiteLog } from './suiteOutput.ts';
import { detectTestCmd, runTests, type TestResult } from './tests.ts';

/** The ticket's test command, handed to the worker session by the CLI runner. */
export const WORKER_TEST_CMD_ENV = 'FOREMAN_WORKER_TEST_CMD';
/** Which run the worker session belongs to, handed to it the same way. Unset (an older worker env, a person at a shell): as before. */
export const RUN_ID_ENV = 'FOREMAN_RUN_ID';

/** This run's slot socket (slotServer.ts), in a sandboxed worker's environment. */
export const SLOT_SOCK_ENV = 'FOREMAN_SLOT_SOCK';

/** Exit code when this run already has a suite run in progress: nothing was run, and no slot was taken. */
export const EXIT_ALREADY_RUNNING = 4;
/** Lines of the suite's own output printed at the end; the whole of it is in the saved file. */
export const TAIL_LINES_FAILED = 40;
const TAIL_LINES_PASSED = 20;
/** A daemon too old to say how many are ahead: the wait is announced once it has lasted this long. */
const QUEUED_NOTICE_MS = 2_000;

/** Who is asking for a slot, when the worker env says: the daemon then holds this run to one suite run at a time. */
export interface SlotCaller {
  runId: string;
  /** Where this run's output will be saved, so a refused second invocation can be told. */
  output?: string | null;
}

/** The daemon's refusal: this run already has a slot request open (waiting or running its suite). */
export interface SlotBusy {
  busy: { secs: number; pid: number | null; output: string | null };
}

export function parseBusy(body: string): SlotBusy {
  // `busy <seconds> <pid|-> <path…>` (slots.ts claimRunLease); anything else still means busy.
  const m = /^busy (\d+) (\d+|-)(?: (.+))?$/.exec(body.trim().split('\n')[0] ?? '');
  return { busy: { secs: m ? Number(m[1]) : 0, pid: m && m[2] !== '-' ? Number(m[2]) : null, output: m?.[3] ?? null } };
}

/**
 * The full-suite commands, as the CLI matches a `Bash(<cmd>:*)` rule: the command itself, or it followed by a space
 * and arguments. The worker is denied them directly (cliRunners.ts workerShellDenylist), and run here they take a
 * slot, like the ticket's own test command.
 */
export const SUITE_COMMANDS: readonly string[] = ['npm test', 'npm t', 'npm run test', 'npm run verify'];

/** One argument as a word for sh: as it is when sh would read nothing in it, else single-quoted. */
function shWord(a: string): string {
  return /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
}

/**
 * The arguments after `--` as the line runTests hands to sh, each still the one word the worker's shell made it:
 * `--test-name-pattern="a b|c"` stays one argument, as when the worker ran the command directly.
 */
export function commandLine(args: readonly string[]): string {
  return args.map(shWord).join(' ');
}

/**
 * Whether the arguments after `--` are a targeted run: `node --test …`, `npx tsc …` or `npm run <script>` other
 * than a full suite — the commands a worker used to be allowed to run directly, where they took no slot. Only the
 * leading words are checked: the rest go to sh quoted (commandLine), so they are arguments and nothing else, and it
 * all runs in the sandbox anyway. The script must come right after `run`: a flag there (`npm run --silent verify`)
 * could hide a full suite, which then takes a slot.
 */
export function targetedCommand(args: readonly string[]): boolean {
  const [a, b, c] = args;
  if (a === 'node' && b === '--test') return true;
  if (a === 'npx' && b === 'tsc') return true;
  return a === 'npm' && b === 'run' && c !== undefined && /^[\w:.][\w:.-]*$/.test(c) && !SUITE_COMMANDS.includes(`npm run ${c}`);
}

/**
 * Whether `cmd` may run through the wrapper: the ticket's own test command, or
 * one of the test-shaped commands, which the worker may run only through here.
 * The ticket's command with extra arguments (`python3 -m pytest -q tests/x.py`)
 * is how a non-npm project runs one file, since that command is not granted
 * directly. Anything chained, substituted or redirected is refused — the
 * wrapper hands the command to sh.
 */
export function wrappableCommand(cmd: string, ticketCmd: string | null, detectedCmd: string | null = null): boolean {
  const c = cmd.trim();
  if (!c) return false;
  const ticket = ticketCmd?.trim();
  if (ticket && c === ticket) return true;
  // Detected, not chosen for this ticket: exactly as detected, no extra arguments.
  if (detectedCmd?.trim() && c === detectedCmd.trim()) return true;
  if (/[;&|`$<>()\n\\]/.test(c)) return false;
  if (ticket && c.startsWith(`${ticket} `)) return true;
  return /^(npm (test|t|run [\w:.-]+)|node --test|npx tsc)(\s|$)/.test(c);
}

/**
 * Hold a verify slot on the daemon at `base`. Resolves with a release function
 * once the slot is granted, or null when there is no daemon to ask (refused, or
 * one too old to have the endpoint) — the caller then runs unslotted, as it
 * would have before. `onQueued` is called at most once, when the caller is
 * known to be waiting, with how many are ahead of it (null: the daemon did not
 * say). With `caller`, a daemon that already has a request open for that run
 * answers busy: nothing is held, and the caller must not run.
 */
export function holdSlot(
  base: string,
  onQueued: (ahead: number | null) => void,
  maxWaitMs = Infinity,
  caller?: SlotCaller | null,
): Promise<(() => void) | null | 'timeout' | SlotBusy> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let notice: NodeJS.Timeout | undefined;
    let told = false;
    const waiting = (ahead: number | null): void => {
      clearTimeout(notice);
      if (told || settled) return;
      told = true;
      onQueued(ahead);
    };
    const done = (v: (() => void) | null | 'timeout' | SlotBusy): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(notice);
      resolve(v);
    };
    const headers: Record<string, string> = {};
    if (caller?.runId) {
      headers[RUN_HEADER] = caller.runId;
      headers[WRAPPER_PID_HEADER] = String(process.pid);
      // A header takes no control characters or non-ASCII: such a path is simply not announced.
      if (caller.output && /^[\x20-\x7e]+$/.test(caller.output)) headers[OUTPUT_HEADER] = caller.output;
    }
    // Client-side: a wait past this gives up (the closed socket drops our place
    // in the daemon's queue) rather than hold the worker's whole turn.
    if (Number.isFinite(maxWaitMs)) {
      timer = setTimeout(() => {
        done('timeout');
        req.destroy();
      }, maxWaitMs);
      timer.unref?.();
    }
    const req = http.request(`${base}/api/verify-slot`, { method: 'POST', headers }, (res) => {
      if (res.statusCode === 409 && caller?.runId) {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { if (body.length < 4096) body += chunk; });
        res.on('end', () => done(parseBusy(body)));
        res.on('close', () => done(parseBusy(body)));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        return done(null);
      }
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line === 'queued') {
            if (!told && !notice) {
              notice = setTimeout(() => waiting(null), QUEUED_NOTICE_MS);
              notice.unref?.();
            }
          } else if (/^ahead \d+$/.test(line)) waiting(Number(line.slice(6)));
          else if (line.startsWith('granted')) done(() => req.destroy());
        }
      });
      // The daemon ended the lease (stopping, or the lease outlived its cap).
      res.on('close', () => done(null));
    });
    req.on('error', () => done(null));
    req.end();
  });
}

/** How long the wrapper waits for a slot before giving up, FOREMAN_SLOT_WAIT_MS (default 10 minutes). */
export function slotWaitMs(): number {
  const ms = Number(process.env['FOREMAN_SLOT_WAIT_MS']);
  return Number.isFinite(ms) && ms > 0 ? ms : 10 * 60_000;
}

/** stdout, for a reader that may have gone: `| head -1` closing the pipe must not end the wrapper (or its suite). */
let stdoutGone = false;
function out(text: string): void {
  if (!stdoutGone) process.stdout.write(text);
}

/** `--saved`: print the newest saved output of this run. Runs nothing and takes no slot. */
async function printSaved(runId: string | null): Promise<number> {
  const dir = outputDir(process.cwd());
  const newest = dir ? savedOutputs(dir, runId)[0] : undefined;
  if (!newest) {
    process.stderr.write('testSlot: no saved suite output for this run yet\n');
    return 2;
  }
  process.stderr.write(`testSlot: ${newest}\n`);
  await new Promise<void>((resolve) => {
    const src = fs.createReadStream(newest);
    src.on('error', () => resolve());
    src.on('close', () => resolve());
    process.stdout.on('error', () => src.destroy());
    src.pipe(process.stdout, { end: false });
  });
  return 0;
}

/** Before any command runs: the freeze recorder, and a signal that stops the command when this process is stopped. */
async function stopSignal(): Promise<AbortSignal> {
  // The marker and any frozen leftover groups of the command go in <home>/frozen; refused to a sandboxed worker (said on stderr).
  await installProcessRecorder(config.home);
  const controller = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.once(sig, () => controller.abort());
  }
  return controller.signal;
}

/** A targeted run: at once, its output as it comes, exit 0 or 1. No slot, no claim, nothing saved for the daemon. */
async function runTargeted(cmd: string): Promise<number> {
  process.stderr.write(`testSlot: running ${cmd} now (a targeted run: no test slot, output not saved)\n`);
  const result = await runTests(process.cwd(), cmd, await stopSignal(), (line) => out(`${line}\n`));
  process.stderr.write(`testSlot: ${cmd} ${result.passed ? 'PASSED' : 'FAILED'}\n`);
  return result.passed ? 0 : 1;
}

/** The command the wrapper's arguments ask for, and whether it is a targeted run; or why it is refused. */
export function chooseCommand(argv: readonly string[], ticketCmd: string | null, detected: string | null): { cmd: string; targeted: boolean } | { refused: string } {
  const dash = argv.indexOf('--');
  const args = dash >= 0 ? argv.slice(dash + 1) : null;
  const cmd = args ? commandLine(args).trim() : ticketCmd ?? detected ?? '';
  if (!cmd) {
    return {
      refused:
        'testSlot: no test command for this directory (the ticket names none and none was detected), so there is no ' +
        'suite to run. A targeted command still runs after -- (node --test <file>, npx tsc, npm run <script>). Do not ' +
        'add a manifest or script to make one: report each check you could not run as an (operator) check with its ' +
        'exact command\n',
    };
  }
  if (args && targetedCommand(args)) return { cmd, targeted: true };
  if (!wrappableCommand(cmd, ticketCmd, detected)) {
    return {
      refused:
        `testSlot: refused '${cmd}': only the ticket's test command, npm test, npm run <script>, ` +
        'node --test or npx tsc run through here\n',
    };
  }
  return { cmd, targeted: false };
}

/** A finished suite run: its result file, and what is printed of it. `saved` is the last line for a saved output. */
export function reportSuite(
  cmd: string, result: TestResult, log: SuiteLog, out: (text: string) => void, err: (text: string) => void, saved: (file: string) => string,
): number {
  log.close();
  // The end of the output, then every failing test LAST: whatever slice of this a reader keeps (`| tail`), the
  // assertions and the two lines below are in it.
  const tail = log.lastLines(result.passed ? TAIL_LINES_PASSED : TAIL_LINES_FAILED);
  if (tail.length) out(`--- last ${tail.length} of ${log.lines} lines ---\n${tail.join('\n')}\n`);
  if (!result.passed && log.failing.lines.length) {
    out(`--- failing tests ---\n${log.failing.lines.join('\n')}\n`);
    if (log.failing.dropped) out(`(${log.failing.dropped} more lines of failing tests are in the saved output)\n`);
  }
  const verdict = `testSlot: ${cmd} ${result.passed ? 'PASSED' : 'FAILED'}\n`;
  // For the daemon (workerSuite.ts), beside the output, which stays exactly the suite's. A run cut short writes none.
  if (log.file && !log.problem) try { fs.writeFileSync(resultFileFor(log.file), verdict, { flag: 'wx', mode: 0o600 }); } catch { /* stderr has it */ }
  err(verdict);
  out(
    log.file && !log.problem
      ? `testSlot: full output saved to ${saved(log.file)} (${log.lines} lines)\n`
      : `testSlot: full output NOT saved (${log.problem ?? 'unknown'})\n`,
  );
  return result.passed ? 0 : 1;
}

/** A sandboxed worker's wrapper: the daemon runs it. No socket answer is an error, never a run of our own. */
function askDaemon(sock: string, argv: string[]): Promise<number> {
  return new Promise((resolve) => {
    let code: number | null = null;
    let buf = '';
    const conn = net.connect(sock, () => conn.write(`${JSON.stringify(argv)}\n`));
    conn.setEncoding('utf8');
    conn.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, nl)) as { o?: string; e?: string; x?: number };
        buf = buf.slice(nl + 1);
        if (msg.o !== undefined) out(msg.o);
        if (msg.e !== undefined) process.stderr.write(msg.e);
        if (msg.x !== undefined) code = msg.x;
      }
    });
    conn.on('error', (err) => process.stderr.write(`testSlot: the daemon's slot socket: ${err.message}\n`));
    conn.on('close', () => {
      if (code === null) process.stderr.write('testSlot: the daemon ended this run before it finished; nothing here counts\n');
      resolve(code ?? 2);
    });
  });
}

async function main(argv: string[]): Promise<number> {
  // A reader that closed the pipe gets no more output; the suite and its saved file are not its to end.
  process.stdout.on('error', () => { stdoutGone = true; });
  const sock = process.env[SLOT_SOCK_ENV]?.trim();
  if (sock) return askDaemon(sock, argv);
  const runId = process.env[RUN_ID_ENV]?.trim() || null;
  // This wrapper's to send, not the suite's to inherit: a suite that starts wrappers of its own is not this run asking again.
  delete process.env[RUN_ID_ENV];
  if (argv[0] === '--saved') return printSaved(runId);
  const ticketCmd = process.env[WORKER_TEST_CMD_ENV]?.trim() || null;
  const chosen = chooseCommand(argv, ticketCmd, ticketCmd ? null : detectTestCmd(process.cwd()));
  if ('refused' in chosen) {
    process.stderr.write(chosen.refused);
    return 2;
  }
  const { cmd } = chosen;
  if (chosen.targeted) return runTargeted(cmd);

  const base = daemonUrl(config.host, config.port);
  const started = Date.now();
  const maxWait = slotWaitMs();
  // Named before the slot is asked for, so a second invocation refused meanwhile can be told where to look.
  const outputPath = SuiteLog.pathFor(process.cwd(), runId);
  let waited = false;
  const release = await holdSlot(
    base,
    (ahead) => {
      waited = true;
      process.stderr.write(`testSlot: waiting for a test slot${ahead === null ? '' : ` (${ahead} ahead)`}\n`);
    },
    maxWait,
    runId ? { runId, output: outputPath } : null,
  );
  if (release === 'timeout') {
    // Never run unslotted here: the slot exists because the machine is loaded.
    process.stderr.write(
      `testSlot: slot wait exceeded (${Math.round(maxWait / 1000)}s, FOREMAN_SLOT_WAIT_MS); ${cmd} was NOT run. ` +
        'Retry later, or run a targeted test file with `-- node --test <file>`, which takes no slot.\n',
    );
    return 3;
  }
  if (release && typeof release !== 'function') {
    const { secs, pid, output } = release.busy;
    process.stderr.write(
      `testSlot: a suite run for this ticket is already in progress (started ${secs} s ago${pid === null ? '' : `, pid ${pid}`}); ` +
        `wait for it — its full output will be at ${output ?? 'the path on its last line'}\n`,
    );
    return EXIT_ALREADY_RUNNING;
  }
  const waitedS = Math.round((Date.now() - started) / 1000);
  if (release) {
    if (waited) process.stderr.write(`testSlot: test slot granted after ${waitedS} s\n`);
    process.stderr.write(`testSlot: slot held after ${waitedS}s; running ${cmd}\n`);
  } else {
    process.stderr.write(`testSlot: no Foreman daemon at ${base} to share slots with; running ${cmd} unslotted\n`);
  }

  const stopped = await stopSignal();
  const log = SuiteLog.open(outputPath, runId, TAIL_LINES_FAILED);
  try {
    const result = await runTests(process.cwd(), cmd, stopped, (line) => log.line(line));
    if (stopped.aborted) log.line('testSlot: stopped by a signal before the suite finished; this output is cut short');
    return reportSuite(cmd, result, log, out, (text) => process.stderr.write(text), (file) => file);
  } finally {
    log.close();
    release?.();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then(
    // Whatever was printed has left this process before it exits (a reader that is gone is not waited for).
    (code) => (stdoutGone ? process.exit(code) : process.stdout.write('', () => process.exit(code))),
    (err: unknown) => {
      process.stderr.write(`testSlot: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(2);
    },
  );
}
