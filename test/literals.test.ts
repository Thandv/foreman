import { scratchDir } from './env.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkLiteralsAsync, demandedLiterals, literalNote, ungroundedLiterals } from '../src/verify/literals.ts';

test('demandedLiterals pulls every scanned string from a critique, in each quote style, once', () => {
  const critique = [
    "Change it to `includes(\"closest('[data-card]')\")`.",
    "Also `search.includes(\"class: 'learn-lang'\")` and body.indexOf('S.notRun = null').",
    'And `x.includes(`button[${attr}]`)` plus a repeat: includes("closest(\'[data-card]\')").',
    "Too short to mean anything: includes('ab').",
  ].join('\n');
  assert.deepEqual(demandedLiterals(critique), [
    "closest('[data-card]')",
    "class: 'learn-lang'",
    'S.notRun = null',
    'button[${attr}]',
  ]);
  assert.deepEqual(demandedLiterals("Assert `body.includes('it\\'s here')`."), ["it's here"], 'escapes are undone');
  assert.deepEqual(demandedLiterals('no scans here, only prose about includes and indexOf'), []);
});

function repo(files: Record<string, string>, untracked: Record<string, string> = {}): string {
  const dir = scratchDir('foreman-literals-');
  const git = (...a: string[]): void => void execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  const write = (m: Record<string, string>): void => {
    for (const [rel, body] of Object.entries(m)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    }
  };
  write(files);
  git('add', '-A');
  git('commit', '-qm', 'base');
  write(untracked);
  return dir;
}

test('a demanded string that only a test file contains is still ungrounded; the real form and new files ground', () => {
  const dir = repo(
    {
      'ui/app.js': "const pick = (attr) => e.target.closest(`button[${attr}]`)?.getAttribute(attr);\n",
      'test/app.test.ts': "assert.ok(body.includes(\"closest('[data-card]')\"));\n",
    },
    { 'ui/new.js': 'S.notRun = null;\n' },
  );
  try {
    const critique =
      "Use `includes(\"closest('[data-card]')\")`, keep `includes('closest(`button[${attr}]`)')`... " +
      "and `includes('S.notRun = null')`.";
    assert.deepEqual(ungroundedLiterals(critique, dir), ["closest('[data-card]')"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no claim about a tree that cannot be listed, and none when nothing is demanded', () => {
  const plain = scratchDir('foreman-literals-nogit-');
  try {
    assert.deepEqual(ungroundedLiterals("includes('anything at all')", plain), []);
    assert.deepEqual(ungroundedLiterals('prose only', plain), []);
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
  }
});

test('the note names each missing string and tells the reviewer it may not fail on it again', () => {
  const note = literalNote(["closest('[data-card]')"]);
  assert.match(note, /^FOREMAN CHECK \(deterministic\)/);
  assert.match(note, /- closest\('\[data-card\]'\)/);
  assert.match(note, /Meet the INTENT/);
  assert.match(note, /may not fail the work again/);
});

test('a git whose grandchild holds stdout open yields the could-not-check note within the cap and leaves no sleeper', async () => {
  const root = fs.realpathSync(scratchDir('foreman-literals-stall-'));
  const bin = path.join(root, 'bin');
  const tree = path.join(root, 'tree');
  fs.mkdirSync(bin);
  fs.mkdirSync(tree);
  const pidFile = path.join(root, 'sleeper.pid');
  // The shim backgrounds a sleeper that inherits stdout, then stalls itself: a pipe would never reach EOF.
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nsleep 30 &\necho $! > '${pidFile}'\nexec sleep 30\n`, { mode: 0o755 });
  const oldPath = process.env['PATH'];
  process.env['PATH'] = `${bin}${path.delimiter}${oldPath ?? ''}`;
  let pid = 0;
  try {
    const t0 = Date.now();
    const out = await checkLiteralsAsync('assert src.includes("someVeryUniqueLiteral")', tree);
    const took = Date.now() - t0;
    assert.ok(took < 20_000, `returned in ${took}ms (the shim sleeps 30 s; the cap is 5 s)`);
    assert.deepEqual(out.missing, []);
    assert.match(out.note ?? '', /^FOREMAN CHECK \(deterministic\): could not check.*git ls-files failed: ETIMEDOUT/);
    pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    const deadline = Date.now() + 2_000;
    const alive = (): boolean => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    while (alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(alive(), false, 'the stdout-holding sleeper was killed');
  } finally {
    process.env['PATH'] = oldPath;
    if (pid > 0) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a tree that cannot be listed gives the could-not-check note and no exception', async () => {
  const plain = scratchDir('foreman-literals-nogit2-');
  try {
    const out = await checkLiteralsAsync("includes('anything at all')", plain);
    assert.deepEqual(out.missing, []);
    assert.match(out.note ?? '', /could not check .*git ls-files failed: \w+/);
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
  }
});
