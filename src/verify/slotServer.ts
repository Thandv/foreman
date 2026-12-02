/**
 * The daemon's side of a sandboxed worker's slot wrapper (FOREMAN_SANDBOX=all). A sandbox cannot be nested, so the
 * wrapper inside the worker's cannot put a suite under the tests profile; the daemon runs it instead.
 *
 * One unix socket per run, in a directory of its own that the worker can connect to and not write. The request is the
 * wrapper's arguments, nothing else: which jail, which run and which test command come from the daemon's own records
 * (SlotRun), and the arguments are judged by the same rules as in the wrapper (chooseCommand). The command runs
 * through runTests, so under profile-tests.sb with testEnv: the worker's token is not in its environment.
 *
 * Wire: one JSON array line in; out, JSON lines: {o} stdout text, {e} stderr text, {x} exit code. A connection that
 * closes stops its command.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { swallowed } from '../debug.ts';
import { acquireVerifySlot, claimRunLease, OUTPUT_HEADER, RUN_HEADER, VerifyWaitAborted } from './slots.ts';
import { outputDir, savedOutputs, SuiteLog } from './suiteOutput.ts';
import { chooseCommand, EXIT_ALREADY_RUNNING, parseBusy, reportSuite, slotWaitMs, TAIL_LINES_FAILED } from './testSlot.ts';
import { detectTestCmd, removeScratch, runTests } from './tests.ts';

export interface SlotRun {
  runId: string;
  jail: string;
  testCmd: string | null;
  signal: AbortSignal;
  /** The run started (true) or stopped (false) waiting for a slot. */
  queued?: (on: boolean) => void;
}

const MAX_REQUEST = 64 * 1024;
const REQUEST_MS = 10_000;
/** A client that does not read what its command prints is dropped, not buffered without end. */
const MAX_UNREAD = 8 * 1024 * 1024;
/** Commands of one run at the same time. */
const MAX_OPEN = 4;

function parseRequest(line: string): string[] | null {
  try {
    const v: unknown = JSON.parse(line);
    return Array.isArray(v) && v.every((a) => typeof a === 'string' && !a.includes('\0')) ? (v as string[]) : null;
  } catch {
    return null;
  }
}

/** Start listening. `close()` ends every command still running and resolves once none is. */
export async function startSlotServer(run: SlotRun): Promise<{ sock: string; close: () => Promise<void> }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fs')));
  const sock = path.join(dir, 's');
  // Once, before the worker starts: never read from a tree it is writing.
  const detected = run.testCmd ? null : detectTestCmd(run.jail);
  const ending = new AbortController();
  const open = new Set<Promise<void>>();

  const serve = async (conn: net.Socket, argv: string[]): Promise<number> => {
    const gone = new AbortController();
    conn.on('close', () => gone.abort());
    if (conn.destroyed) gone.abort();
    const signal = AbortSignal.any([run.signal, ending.signal, gone.signal]);
    const send = (msg: { o?: string; e?: string }): void => {
      if (conn.destroyed) return;
      conn.write(`${JSON.stringify(msg)}\n`);
      if (conn.writableLength > MAX_UNREAD) conn.destroy();
    };
    const out = (o: string): void => send({ o });
    const err = (e: string): void => send({ e });

    if (argv[0] === '--saved') {
      const outDir = outputDir(run.jail);
      const newest = outDir ? savedOutputs(outDir, run.runId)[0] : undefined;
      if (!newest) {
        err('testSlot: no saved suite output for this run yet\n');
        return 2;
      }
      for await (const chunk of fs.createReadStream(newest, { encoding: 'utf8' })) {
        if (signal.aborted) break;
        out(chunk as string);
        if (conn.writableNeedDrain) await new Promise<void>((r) => { conn.once('drain', r); conn.once('close', () => r()); });
      }
      return 0;
    }
    const chosen = chooseCommand(argv, run.testCmd, detected);
    if ('refused' in chosen) {
      err(chosen.refused);
      return 2;
    }
    const { cmd } = chosen;
    if (chosen.targeted) {
      err(`testSlot: running ${cmd} now (a targeted run: no test slot, output not saved)\n`);
      const result = await runTests(run.jail, cmd, signal, (line) => out(`${line}\n`));
      err(`testSlot: ${cmd} ${result.passed ? 'PASSED' : 'FAILED'}\n`);
      return result.passed ? 0 : 1;
    }

    const outputPath = SuiteLog.pathFor(run.jail, run.runId);
    const lease = claimRunLease({ [RUN_HEADER]: run.runId, [OUTPUT_HEADER]: outputPath ?? undefined });
    if (lease.busy) {
      err(`testSlot: a suite run for this ticket is already in progress (started ${parseBusy(lease.busy).busy.secs} s ago); wait for it\n`);
      return EXIT_ALREADY_RUNNING;
    }
    let release: (() => void) | null = null;
    try {
      const limit = AbortSignal.timeout(slotWaitMs());
      run.queued?.(true);
      try {
        const slot = await acquireVerifySlot(AbortSignal.any([signal, limit]));
        release = slot.release;
        err(`testSlot: slot held after ${Math.round(slot.waitedMs / 1000)}s; running ${cmd}\n`);
      } catch (e) {
        if (!(e instanceof VerifyWaitAborted)) throw e;
        if (limit.aborted) {
          err(`testSlot: slot wait exceeded (${Math.round(slotWaitMs() / 1000)}s, FOREMAN_SLOT_WAIT_MS); ${cmd} was NOT run. ` +
            'Retry later, or run a targeted test file with `-- node --test <file>`, which takes no slot.\n');
        }
        return 3;
      } finally {
        run.queued?.(false);
      }
      const log = SuiteLog.open(outputPath, run.runId, TAIL_LINES_FAILED);
      try {
        const result = await runTests(run.jail, cmd, signal, (line) => log.line(line));
        if (signal.aborted) log.line('testSlot: stopped by a signal before the suite finished; this output is cut short');
        return reportSuite(cmd, result, log, out, err, () => 'the daemon; print it with --saved');
      } finally {
        log.close();
      }
    } finally {
      release?.();
      lease.release();
    }
  };

  const server = net.createServer((conn) => {
    conn.on('error', () => {}); // 'close' follows
    if (open.size >= MAX_OPEN) return void conn.end(`${JSON.stringify({ e: `testSlot: ${MAX_OPEN} commands of this run are already running; wait for one\n`, x: EXIT_ALREADY_RUNNING })}\n`);
    let buf = '';
    const timer = setTimeout(() => conn.destroy(), REQUEST_MS);
    conn.on('close', () => clearTimeout(timer));
    conn.setEncoding('utf8');
    conn.on('data', function read(chunk: string) {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) {
        if (buf.length > MAX_REQUEST) conn.destroy();
        return;
      }
      clearTimeout(timer);
      conn.off('data', read);
      conn.resume(); // so 'close' is seen; anything more it sends is ignored
      const argv = nl <= MAX_REQUEST ? parseRequest(buf.slice(0, nl)) : null;
      if (!argv || open.size >= MAX_OPEN || ending.signal.aborted) return void conn.destroy();
      const job = serve(conn, argv)
        .then((x) => void conn.end(`${JSON.stringify({ x })}\n`))
        .catch((e: unknown) => {
          swallowed('slot', 'worker command', e);
          conn.destroy();
        })
        .finally(() => open.delete(job));
      open.add(job);
    });
  });
  const conns = new Set<net.Socket>();
  server.on('connection', (c) => { conns.add(c); c.on('close', () => conns.delete(c)); });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sock, resolve);
    });
  } catch (err) {
    removeScratch(dir);
    throw err;
  }
  server.on('error', (e) => swallowed('slot', 'server', e));
  return {
    sock,
    close: async () => {
      ending.abort();
      const closed = new Promise<void>((r) => server.close(() => r()));
      await Promise.allSettled(open);
      for (const c of conns) c.destroy();
      await closed;
      removeScratch(dir);
    },
  };
}
