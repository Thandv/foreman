// The headless worker's SHELL brief (src/scheduler.ts shellBrief): a worker with no way to run a check must not make
// one. Two workers on a project with no test command wrote a package.json to run chmod, shellcheck, rm -rf and the
// game engine through `npm run`, as the brief then told them to; the review failed one for the stray manifest.
import { scratchDir } from './env.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/queue.ts';
import { Scheduler, shellBrief, type VerifyArgs } from '../src/scheduler.ts';
import { testSlotCommand } from '../src/runners/cliRunners.ts';

const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

const NO_SUITE = 'This ticket has no test command and none was detected in this project, so there is no suite to run; do not make one.';
const NEVER_MAKE_ONE =
  'Never add a manifest, script, wrapper or config the ticket did not ask for (a package.json, Makefile, .npmrc, shell ' +
  'script or settings file) to run something this list refuses: list each check you could not run in your final ' +
  'report as `(operator) <exact command>`, and the operator runs it at the gate.';

test('the brief never sends a worker to write a package.json script to run a tool, and says what to do with a check it cannot run', () => {
  delete process.env['FOREMAN_CLAUDE_ALLOWED_TOOLS'];
  for (const suiteCmd of ['npm run verify', null]) {
    const brief = shellBrief({ runner: 'claude-code', testCmd: suiteCmd }, suiteCmd);
    assert.doesNotMatch(brief, /add a script to package\.json|that script is part of your diff/, `${suiteCmd}`);
    assert.ok(brief.includes(NEVER_MAKE_ONE), brief);
    assert.ok(brief.includes(`\`${testSlotCommand()} -- node --test <file>\`, or \`-- npx tsc --noEmit\`, \`-- npm run <script>\``), 'project code runs through the wrapper');
  }
});

test('the brief names Monitor and TaskStop, which a worker uses to watch and stop its own background runs', () => {
  delete process.env['FOREMAN_CLAUDE_ALLOWED_TOOLS'];
  for (const suiteCmd of ['npm run verify', null]) {
    const brief = shellBrief({ runner: 'claude-code', testCmd: suiteCmd }, suiteCmd);
    assert.match(brief, /Monitor and TaskStop watch and stop a command you started with run_in_background/, `${suiteCmd}`);
  }
});

test('with no test command the brief says so plainly and never sends the worker to run a suite; a detected one is a suite', () => {
  delete process.env['FOREMAN_CLAUDE_ALLOWED_TOOLS'];
  const none = shellBrief({ runner: 'claude-code', testCmd: null }, null);
  assert.ok(none.includes(NO_SUITE), none);
  assert.doesNotMatch(none, /FULL test suite|Run the suite yourself|ONCE, alone/);
  assert.equal(shellBrief({ runner: 'claude-code', testCmd: '  ' }, '  '), none, 'a blank command is none');
  const detected = shellBrief({ runner: 'claude-code', testCmd: null }, 'npm test --silent');
  assert.ok(detected.includes(`Run the FULL test suite only as \`${testSlotCommand()}\``), detected);
  assert.ok(!detected.includes(NO_SUITE));
  // Unset, the ticket's own command decides, as before.
  assert.ok(shellBrief({ runner: 'claude-code', testCmd: null }).includes(NO_SUITE));
  assert.ok(!shellBrief({ runner: 'claude-code', testCmd: 'make test' }).includes(NO_SUITE));
  // An operator's own allow list without the wrapper: the same plain sentence, not "run the test command yourself".
  process.env['FOREMAN_CLAUDE_ALLOWED_TOOLS'] = 'Bash(make:*)';
  try {
    const own = shellBrief({ runner: 'claude-code', testCmd: null }, null);
    assert.ok(own.includes(NO_SUITE) && own.includes(NEVER_MAKE_ONE), own);
    assert.doesNotMatch(own, /Run the test command yourself/);
  } finally {
    delete process.env['FOREMAN_CLAUDE_ALLOWED_TOOLS'];
  }
});

test('the scheduler tells each worker whether its jail has a suite: none in a project with no test command, the detected one in an npm project', { timeout: 300_000 }, async (t) => {
  const root = fs.realpathSync(scratchDir('foreman-shellbrief-'));
  const repo = (name: string, files: Record<string, string>): string => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@example.com');
    git(dir, 'config', 'user.name', 't');
    for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    return dir;
  };
  // A game project: a shell test script nothing detects, no package.json. And an npm project with a test script.
  const game = repo('game', { 'README.md': 'a game\n', 'test.sh': '#!/bin/sh\nexit 0\n' });
  const npm = repo('npm', { 'package.json': JSON.stringify({ private: true, scripts: { test: 'node -e 0' } }) });
  const prompts = path.join(root, 'prompts');
  fs.mkdirSync(prompts);
  // A stand-in CLI: keeps the brief it was given (-p), then ends the round with no change.
  const bin = path.join(root, 'claude');
  fs.writeFileSync(bin, [
    '#!/bin/sh',
    'case " $* " in *" -p "*) ;; *) echo "2.1.287 (Claude Code)"; exit 0 ;; esac',
    'while [ $# -gt 0 ]; do',
    `  if [ "$1" = "-p" ]; then printf '%s' "$2" > '${prompts}/'$$; break; fi`,
    '  shift',
    'done',
    `echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"s-1"}'`,
    '',
  ].join('\n'), { mode: 0o755 });
  process.env['FOREMAN_CLAUDE_BIN'] = bin;
  const store = new Store(':memory:');
  const sched = new Scheduler(store, {
    tickMs: 5,
    maxWorkers: 1,
    verify: async (args: VerifyArgs) => store.addVerdict({
      runId: args.runId, taskId: args.task.id, verdict: 'pass', disagreement: false, critique: 'ok',
      council: [{ model: 'local-0', provider: 'ollama', local: true, verdict: 'pass', confidence: 0.9, critique: 'ok', costUsd: 0, latencyMs: 5 }],
    }),
  });
  t.after(async () => {
    await sched.stop();
    store.close();
    delete process.env['FOREMAN_CLAUDE_BIN'];
    fs.rmSync(root, { recursive: true, force: true });
  });
  store.addTask({ title: 'game ticket', kind: 'code', runner: 'claude-code', repo: game, prompt: 'GAME-TICKET' });
  store.addTask({ title: 'npm ticket', kind: 'code', runner: 'claude-code', repo: npm, prompt: 'NPM-TICKET' });
  const briefs = (): string[] => fs.readdirSync(prompts).map((f) => fs.readFileSync(path.join(prompts, f), 'utf8'));
  const deadline = Date.now() + 240_000;
  while (briefs().length < 2 && Date.now() < deadline) {
    await sched.tick();
    await new Promise((r) => setTimeout(r, 10));
  }
  const gameBrief = briefs().find((b) => b.includes('GAME-TICKET'));
  const npmBrief = briefs().find((b) => b.includes('NPM-TICKET'));
  assert.ok(gameBrief && npmBrief, `both workers started (${briefs().length} briefs)`);
  assert.ok(gameBrief.includes(NO_SUITE), gameBrief);
  assert.doesNotMatch(gameBrief, /Run the FULL test suite/);
  assert.ok(npmBrief.includes(`Run the FULL test suite only as \`${testSlotCommand()}\``), npmBrief);
  assert.ok(!npmBrief.includes(NO_SUITE), 'the detected `npm test` is the suite');
  for (const brief of [gameBrief, npmBrief]) assert.ok(brief.includes(NEVER_MAKE_ONE));
});
