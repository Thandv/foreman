import './env.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearPlaybookCache } from '../src/playbooks.ts';
import { claudeCodeSpec, workerShellAllowlist } from '../src/runners/cliRunners.ts';
import { shellBrief } from '../src/scheduler.ts';
import { probeTask } from '../src/types.ts';

function toolsArg(args: string[]): string | undefined {
  const i = args.indexOf('--tools');
  return i >= 0 ? args[i + 1] : undefined;
}

function withRepoPlaybooks<T>(fn: () => T): T {
  const before = process.env['FOREMAN_PLAYBOOKS_DIR'];
  process.env['FOREMAN_PLAYBOOKS_DIR'] = path.resolve('playbooks');
  clearPlaybookCache();
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env['FOREMAN_PLAYBOOKS_DIR'];
    else process.env['FOREMAN_PLAYBOOKS_DIR'] = before;
    clearPlaybookCache();
  }
}

const CODING = 'Bash,Read,Edit,Write,Glob,Grep,Monitor,TaskStop';

test('the worker argv offers exactly the coding tool set in one --tools argument', () => {
  const args = claudeCodeSpec.buildArgs('do it', [], probeTask({ role: 'dev', sensitivity: 'S1' }));
  assert.equal(args.filter((a) => a === '--tools').length, 1);
  assert.equal(toolsArg(args), CODING);
});

test('a worker with a granted web playbook is also offered WebSearch and WebFetch, and only then', () => {
  withRepoPlaybooks(() => {
    const web = claudeCodeSpec.buildArgs('do it', [], probeTask({ role: 'assistant', playbook: 'research', sensitivity: 'S1' }));
    assert.equal(toolsArg(web), `${CODING},WebSearch,WebFetch`);
    const plain = claudeCodeSpec.buildArgs('do it', [], probeTask({ role: 'dev', playbook: 'software', sensitivity: 'S1' }));
    assert.equal(toolsArg(plain), CODING);
  });
});

test('an S2 worker is never offered a web tool, even under a web playbook', () => {
  withRepoPlaybooks(() => {
    const args = claudeCodeSpec.buildArgs('do it', [], probeTask({ role: 'assistant', playbook: 'research', sensitivity: 'S2' }));
    assert.equal(toolsArg(args), CODING);
  });
});

test('the shell brief names exactly the tools --tools offers, and what Monitor and TaskStop are for', () => {
  withRepoPlaybooks(() => {
    const tasks = [
      probeTask({ runner: 'claude-code', role: 'dev', playbook: 'software', sensitivity: 'S1', testCmd: 'npm test' }),
      probeTask({ runner: 'claude-code', role: 'assistant', playbook: 'research', sensitivity: 'S1' }),
      probeTask({ runner: 'claude-code', role: 'assistant', playbook: 'research', sensitivity: 'S2' }),
    ];
    for (const task of tasks) {
      const brief = shellBrief(task);
      const named = /Your tools are ([^;]+);/.exec(brief)?.[1];
      assert.equal(named?.split(', ').join(','), toolsArg(claudeCodeSpec.buildArgs('do it', [], task)), `${task.playbook} ${task.sensitivity}`);
      assert.match(brief, /Monitor and TaskStop watch and stop a command you started with run_in_background \(a long targeted run, never the full suite\)\./);
    }
  });
});

test('FOREMAN_CLAUDE_ARGS stays last (an operator --tools is merged by the CLI: it adds tools, never narrows)', () => {
  const args = claudeCodeSpec.buildArgs('do it', ['--tools', 'Read'], probeTask({ role: 'dev', sensitivity: 'S1' }));
  assert.deepEqual(args.slice(-2), ['--tools', 'Read']);
  assert.equal(args[args.lastIndexOf('--tools') + 1], 'Read');
});

test('--tools is followed by another flag, never left to swallow a positional', () => {
  const args = claudeCodeSpec.buildArgs('do it', [], probeTask({ role: 'dev', sensitivity: 'S1' }));
  assert.match(args[args.indexOf('--tools') + 2] ?? '', /^--/);
});

test('every tool the allow rules name is offered, and FOREMAN_CLAUDE_ALLOWED_TOOLS leaves --tools alone', () => {
  withRepoPlaybooks(() => {
    const task = probeTask({ role: 'assistant', playbook: 'research', sensitivity: 'S1' });
    const offered = (toolsArg(claudeCodeSpec.buildArgs('do it', [], task)) ?? '').split(',');
    const allow = workerShellAllowlist(task).slice(1);
    const named = allow.map((r) => r.replace(/\(.*$/, '')).filter((n) => n !== 'Bash');
    assert.ok(named.length > 0 && named.every((n) => offered.includes(n)), `allow rules ${named.join(',')} vs offered ${offered.join(',')}`);
    const before = process.env['FOREMAN_CLAUDE_ALLOWED_TOOLS'];
    process.env['FOREMAN_CLAUDE_ALLOWED_TOOLS'] = 'Bash(make:*)';
    try {
      assert.equal(toolsArg(claudeCodeSpec.buildArgs('do it', [], task)), `${CODING},WebSearch,WebFetch`);
    } finally {
      if (before === undefined) delete process.env['FOREMAN_CLAUDE_ALLOWED_TOOLS'];
      else process.env['FOREMAN_CLAUDE_ALLOWED_TOOLS'] = before;
    }
  });
});

test('npm run verify does not run the live isolation script', () => {
  const root = path.resolve('.');
  assert.ok(fs.existsSync(path.join(root, 'scripts/live-tool-isolation.ts')), 'the live script exists under scripts/');
  // The suite is `test/*.test.ts` (package.json) and verify.sh runs scripts/checks/*.ts: neither reaches scripts/live-*.
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.match(pkg.scripts['test']!, /"test\/\*\.test\.ts"/);
  const verify = fs.readFileSync(path.join(root, 'scripts/verify.sh'), 'utf8');
  assert.ok(!verify.includes('live-tool-isolation'), 'verify.sh never names it');
  assert.ok(verify.includes('scripts/checks/*.ts'), 'verify runs only scripts/checks');
  assert.equal(fs.existsSync(path.join(root, 'scripts/checks/live-tool-isolation.ts')), false);
  assert.equal(fs.readdirSync(path.join(root, 'test')).some((f) => f.includes('live-tool-isolation')), false);
});

test('the live script fails a lane whose init event has no tools or mcp_servers array', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreman-fake-claude-'));
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, '#!/bin/sh\n[ "$1" = --version ] && { echo 9.9.9; exit 0; }\necho \'{"type":"system","subtype":"init"}\'\n', { mode: 0o755 });
  try {
    const res = spawnSync(process.execPath, ['scripts/live-tool-isolation.ts'], {
      env: { ...process.env, FOREMAN_CLAUDE_BIN: bin },
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /^FAIL owner: /m, res.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
