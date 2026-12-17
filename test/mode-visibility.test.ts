import { privateTmpdir, scratchDir } from './env.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { modeNotice, modeState, modeSummary, setCloudDown, type ModeState } from '../src/localOnly.ts';
import { reloadSpecs } from '../src/models.ts';
import { SHELL_ENV, whoseLines } from '../src/doctorEnv.ts';
import { skillsSummary } from '../src/skills.ts';
import { Store } from '../src/queue.ts';
import { Scheduler } from '../src/scheduler.ts';
import { createServer } from '../src/server.ts';

privateTmpdir(); // `doctor` runs the slot wrapper (src/doctorJail.ts), which keeps its saved output in the temp dir

const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.ts');
const REASON = "test: the daemon's sign-in lapsed";
const FALLBACK: ModeState = { localOnly: false, fallback: true, setting: 'auto', cloudDown: REASON };
const LOCAL_ONLY: ModeState = { localOnly: true, fallback: false, setting: 'on', cloudDown: null };
const MIXED: ModeState = { localOnly: false, fallback: false, setting: 'auto', cloudDown: null };
const HELD = (n: number): string => `  ·  ${n} queued claude-code ticket(s) held until the Claude CLI is back`;

/** A `claude` for the CLI's own process: `auth status --json` says signed in, or signed out (exit 1, as the real one). */
function fakeClaude(loggedIn: boolean): string {
  const bin = path.join(scratchDir('foreman-modevis-'), 'claude');
  fs.writeFileSync(bin, `#!/bin/sh\necho '{"loggedIn": ${loggedIn}}'\nexit ${loggedIn ? 0 : 1}\n`);
  fs.chmodSync(bin, 0o755);
  return bin;
}
// A CLI that worked the mode out itself, instead of reading the daemon's, would find this one signed in: no fallback.
const SIGNED_IN = fakeClaude(true);
const SIGNED_OUT = fakeClaude(false);

/** A port nothing listens on: Ollama and, for doctor's own test, the daemon. */
const closedPort = (): Promise<number> => new Promise((resolve) => {
  const s = http.createServer();
  s.listen(0, '127.0.0.1', () => {
    const port = (s.address() as AddressInfo).port;
    s.close(() => resolve(port));
  });
});

/** The CLI in its own process against the daemon on `port`, with no FOREMAN_LOCAL_ONLY or FOREMAN_SKILLS_DIR of its own. */
function cli(argv: string[], port: number, extra: Record<string, string> = {}): Promise<{ stdout: string; code: number | null }> {
  const env: NodeJS.ProcessEnv = { ...process.env, FOREMAN_PORT: String(port), FOREMAN_HOST: '127.0.0.1', FOREMAN_CLAUDE_BIN: SIGNED_IN, ...extra };
  delete env['FOREMAN_LOCAL_ONLY'];
  delete env['FOREMAN_SKILLS_DIR'];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...argv], { env });
    let stdout = '';
    // Decoded as a stream: the output carries multi-byte characters (— and ·) that a chunk boundary may split.
    child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
    child.stderr.resume();
    child.on('close', (code) => resolve({ stdout, code }));
  });
}

/**
 * A real daemon (store, idle scheduler, HTTP routes) in this process, so its mode and environment are this process's:
 * `env` is set here for the duration, and none of it reaches the CLI's process.
 */
async function withDaemon(env: Record<string, string>, fn: (store: Store, port: number) => Promise<void>): Promise<void> {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const store = new Store(':memory:');
  const sched = new Scheduler(store, { maxWorkers: 2, tickMs: 5, verifyEnabled: false });
  const server = createServer(store, sched);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn(store, (server.address() as AddressInfo).port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await sched.stop();
    store.close();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    setCloudDown(null);
    reloadSpecs();
  }
}

test('modeSummary renders the mode it is given, whatever this process holds', () => {
  setCloudDown(null);
  assert.deepEqual(modeState(), MIXED, 'this process: mixed');
  assert.equal(modeSummary(), 'mixed (cloud allowed; FOREMAN_LOCAL_ONLY=auto)');
  assert.equal(
    modeSummary(FALLBACK),
    `LOCAL FALLBACK — the Claude CLI is unreachable (${REASON}); Claude-dependent work runs locally or waits. ` +
      'Sign the CLI in, or set FOREMAN_LOCAL_ONLY=0 to stop falling back',
  );
  assert.equal(modeSummary(LOCAL_ONLY), 'LOCAL-ONLY (FOREMAN_LOCAL_ONLY is set)');
  assert.equal(modeSummary({ ...MIXED, setting: 'off' }), 'mixed (cloud allowed; FOREMAN_LOCAL_ONLY=off)');
});

test('ls notice: the fallback counts only queued claude-code tickets; local-only has no count; mixed has no line', () => {
  const tasks = [
    { status: 'queued', runner: 'claude-code' },
    { status: 'queued', runner: 'claude-code' },
    { status: 'queued', runner: 'echo' },
    { status: 'running', runner: 'claude-code' },
    { status: 'blocked', runner: 'claude-code' },
  ];
  assert.equal(modeNotice(FALLBACK, tasks), `mode ${modeSummary(FALLBACK)}${HELD(2)}`);
  assert.equal(modeNotice(FALLBACK, []), `mode ${modeSummary(FALLBACK)}${HELD(0)}`, 'said even with none queued yet');
  assert.equal(modeNotice(LOCAL_ONLY, tasks), 'mode LOCAL-ONLY (FOREMAN_LOCAL_ONLY is set)');
  assert.equal(modeNotice(MIXED, tasks), null);
  assert.equal(modeNotice(undefined, tasks), null, 'a daemon that reports no mode gets no line');
});

test('doctor lines: the daemon\'s value labelled daemon; this shell\'s added, labelled, only where it differs', () => {
  const shell = `skills (${SHELL_ENV}): off (FOREMAN_SKILLS_DIR is not set)`;
  assert.deepEqual(whoseLines('skills', 'off (FOREMAN_SKILLS_DIR is not set)', '/s — 3 loaded, 0 refused'), [
    'skills (daemon): /s — 3 loaded, 0 refused',
    shell,
  ]);
  assert.deepEqual(whoseLines('skills', '/s — 3 loaded, 0 refused', '/s — 3 loaded, 0 refused'), ['skills (daemon): /s — 3 loaded, 0 refused']);
  assert.deepEqual(whoseLines('skills', 'off (FOREMAN_SKILLS_DIR is not set)', null), [shell], 'no daemon: the shell alone');
  assert.deepEqual(whoseLines('skills', 'off (FOREMAN_SKILLS_DIR is not set)', undefined), [
    'skills (daemon): not reported (the daemon runs a build from before /api/doctor reported it; restart it)',
    shell,
  ], 'an older daemon\'s silence is said, never filled in from this shell');
  assert.equal(SHELL_ENV, "this shell's environment");
});

test('foreman ls prints the daemon\'s fallback under the worker line, with the claude-code tickets it holds', async () => {
  await withDaemon({}, async (store, port) => {
    setCloudDown(REASON); // the daemon's process, in auto mode, has seen the Claude CLI fail; the CLI's never has
    store.addTask({ title: 'needs claude', prompt: 'x', runner: 'claude-code' });
    store.addTask({ title: 'needs claude too', prompt: 'x', runner: 'claude-code' });
    store.addTask({ title: 'local', prompt: 'x', runner: 'echo' });
    const r = await cli(['ls'], port);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.stdout.trimEnd().split('\n').slice(-2), ['0/2 workers busy', `mode ${modeSummary(FALLBACK)}${HELD(2)}`]);
  });
});

test('foreman ls says the daemon\'s forced local-only, prints nothing extra in mixed mode, and speaks on an empty board', async () => {
  await withDaemon({}, async (store, port) => {
    store.addTask({ title: 'needs claude', prompt: 'x', runner: 'claude-code' });
    const mixed = await cli(['ls'], port);
    assert.equal(mixed.stdout.trimEnd().split('\n').at(-1), '0/2 workers busy', 'mixed: the worker line is the last');
  });
  await withDaemon({ FOREMAN_LOCAL_ONLY: '1' }, async (store, port) => {
    store.addTask({ title: 'needs claude', prompt: 'x', runner: 'claude-code' });
    const strict = await cli(['ls'], port);
    assert.deepEqual(strict.stdout.trimEnd().split('\n').slice(-2), ['0/2 workers busy', 'mode LOCAL-ONLY (FOREMAN_LOCAL_ONLY is set)']);
  });
  await withDaemon({}, async (_store, port) => {
    setCloudDown(REASON);
    const r = await cli(['ls'], port);
    assert.equal(r.stdout, `no tasks\nmode ${modeSummary(FALLBACK)}${HELD(0)}\n`);
  });
});

test('foreman doctor reports the daemon\'s own mode and skills, labelled, and this shell\'s where they differ', async () => {
  const ollama = `http://127.0.0.1:${await closedPort()}`;
  // The daemon was started with a skills dir and local-only; the shell running doctor has neither.
  await withDaemon({ FOREMAN_LOCAL_ONLY: '1', FOREMAN_SKILLS_DIR: scratchDir('foreman-modevis-skills-'), FOREMAN_OLLAMA_URL: ollama }, async (_store, port) => {
    const daemonSkills = skillsSummary(); // as this process (the daemon) holds it
    assert.notEqual(daemonSkills, 'off (FOREMAN_SKILLS_DIR is not set)');
    const r = await cli(['doctor'], port, { FOREMAN_OLLAMA_URL: ollama });
    assert.equal(r.code, 0, r.stdout);
    const lines = r.stdout.split('\n');
    const at = lines.indexOf('mode (daemon): LOCAL-ONLY (FOREMAN_LOCAL_ONLY is set)');
    assert.ok(at >= 0, r.stdout);
    // The daemon's tiers (and its memory note, on a machine short of memory) stay under the daemon's mode; this
    // shell's mode (auto, signed in: mixed) comes after them.
    const under = lines.slice(at + 1, at + 4).filter((l) => !l.startsWith('⚠ '));
    assert.match(under[0] ?? '', /^ {3}tiers owner=/);
    assert.equal(under[1], `mode (${SHELL_ENV}): mixed (cloud allowed; FOREMAN_LOCAL_ONLY=auto)`);
    const skills = lines.indexOf(`skills (daemon): ${daemonSkills}`);
    assert.ok(skills >= 0, r.stdout);
    assert.equal(lines[skills + 1], `skills (${SHELL_ENV}): off (FOREMAN_SKILLS_DIR is not set)`);
    assert.doesNotMatch(r.stdout, /^(mode|skills)[ :](?!\()/m, 'no unlabelled mode or skills line');
    assert.doesNotMatch(r.stdout, /^daemon: /m);
  });
});

test('foreman doctor with no daemon says so, labels every line as this shell\'s, and exits 1', async () => {
  const closed = await closedPort();
  // This shell's own CLI is signed out: its mode line can only say so if doctor probed it here.
  const r = await cli(['doctor'], closed, { FOREMAN_OLLAMA_URL: `http://127.0.0.1:${closed}`, FOREMAN_CLAUDE_BIN: SIGNED_OUT });
  assert.equal(r.code, 1, r.stdout);
  const lines = r.stdout.split('\n');
  assert.deepEqual(lines.slice(1, 3), [
    `daemon: cannot reach foreman at http://127.0.0.1:${closed} — is 'foreman serve' running?`,
    `every line below describes ${SHELL_ENV}, not the daemon's`,
  ]);
  const signedOut = modeSummary({ ...FALLBACK, cloudDown: 'claude cli is not signed in — run `claude` and /login' });
  assert.ok(lines.includes(`mode (${SHELL_ENV}): ${signedOut}`), r.stdout);
  assert.ok(lines.includes(`skills (${SHELL_ENV}): off (FOREMAN_SKILLS_DIR is not set)`), r.stdout);
  assert.ok(lines.some((l) => l.startsWith('worker suite in a jail: ')), 'the shell\'s own checks still run');
  assert.doesNotMatch(r.stdout, /\(daemon\)|^home |no bench yet/m, 'nothing is reported as the daemon\'s');
});
