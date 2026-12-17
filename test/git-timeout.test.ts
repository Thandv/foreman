import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { pinnedGit } from '../src/isolate.ts';
import { gitInGroup, gitSyncInGroup, gitSubcommand, gitTimeoutMs, gitTimeoutOpts, timedGit } from '../src/gitTimeout.ts';

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k]; }
  try { return await fn(); } finally {
    for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test('a wedged git is killed at FOREMAN_GIT_TIMEOUT_MS: pinnedGit rejects naming the subcommand and no child is left', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-timeout-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const pidFile = path.join(dir, 'pid');
    // exec: the sleeping process IS the child execFile started, so its pid is the one to look for.
    const fake = path.join(bin, 'git');
    fs.writeFileSync(fake, `#!/bin/sh\n[ -n "$FAKE_GIT_WARM" ] && exit 0\necho $$ > "${pidFile}"\nexec sleep 30\n`, { mode: 0o755 });
    // The first run of a new executable can be slow (the OS scans it), longer than the 300 ms bound below.
    execFileSync(fake, [], { env: { ...process.env, FAKE_GIT_WARM: '1' } });
    const t0 = Date.now();
    const err = await withEnv({ PATH: `${bin}:${process.env['PATH']}`, FOREMAN_GIT_TIMEOUT_MS: '300' }, () =>
      pinnedGit(dir, ['status', '--secret-path-argument']).then(() => null, (e: Error) => e));
    assert.ok(err, 'the call rejected');
    assert.ok(Date.now() - t0 < 20_000, `rejected in ${Date.now() - t0}ms (the fake git sleeps 30 s)`);
    // The first git pinnedGit starts is the driver lookup (`config`), so that is the subcommand named.
    assert.match(err.message, /^git (config|status) timed out after 300ms$/);
    assert.ok(!err.message.includes(dir) && !err.message.includes('secret'));
    assert.ok(fs.existsSync(pidFile), 'the fake git ran');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(pid > 1);
    for (let i = 0; i < 20 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(alive(pid), false, 'the git child is gone');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a normal git call still works under the time limit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-timeout-ok-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const { stdout } = await withEnv({ FOREMAN_GIT_TIMEOUT_MS: '20000' }, () => pinnedGit(dir, ['rev-parse', '--is-inside-work-tree']));
    assert.equal(stdout.trim(), 'true');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FOREMAN_GIT_TIMEOUT_MS falls back to 120000 on empty, non-numeric or non-positive values', async () => {
  for (const v of ['', '  ', 'abc', '0', '-5', 'NaN']) {
    await withEnv({ FOREMAN_GIT_TIMEOUT_MS: v }, async () => assert.equal(gitTimeoutMs(), 120_000, JSON.stringify(v)));
  }
  await withEnv({ FOREMAN_GIT_TIMEOUT_MS: '300' }, async () => assert.equal(gitTimeoutMs(), 300));
  assert.equal(gitSubcommand(['-c', 'core.x=1', '-C', '/p/a/th', '--no-optional-locks', 'ls-files', '-z']), 'ls-files');
});

test('a call\'s own shorter limit is kept, and FOREMAN_GIT_TIMEOUT_MS still lowers it', async () => {
  await withEnv({ FOREMAN_GIT_TIMEOUT_MS: '' }, async () => assert.equal(gitTimeoutOpts(5_000).timeout, 5_000));
  await withEnv({ FOREMAN_GIT_TIMEOUT_MS: '300' }, async () => assert.equal(gitTimeoutOpts(5_000).timeout, 300));
});

test('gitTimeoutOpts takes an explicit ms that FOREMAN_GIT_TIMEOUT_MS does not lower', async () => {
  await withEnv({ FOREMAN_GIT_TIMEOUT_MS: '300' }, async () => {
    assert.equal(gitTimeoutOpts(Infinity, 7_000).timeout, 7_000);
    assert.equal(gitTimeoutOpts().timeout, 300);
  });
  assert.deepEqual(gitTimeoutOpts(), { timeout: 120_000, killSignal: 'SIGKILL' });
});

test('a timed-out git group is killed whole: a grandchild holding the pipes is gone and the call settles on its own timer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-group-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const pidFile = path.join(dir, 'grandchild.pid');
    const fake = path.join(bin, 'git');
    // The grandchild inherits git's stdout and stderr, so the pipes stay open as long as it lives.
    fs.writeFileSync(fake, `#!/bin/sh\n[ -n "$FAKE_GIT_WARM" ] && exit 0\nsleep 30 &\necho $! > "${pidFile}"\nwait\n`, { mode: 0o755 });
    execFileSync(fake, [], { env: { ...process.env, FAKE_GIT_WARM: '1' } });
    const args = ['status', '--secret-path-argument'];
    const t0 = Date.now();
    const err = await withEnv({ PATH: `${bin}:${process.env['PATH']}` }, () =>
      timedGit(gitInGroup(args, { cwd: dir, ...gitTimeoutOpts(Infinity, 400) }), args).then(() => null, (e: Error) => e));
    const took = Date.now() - t0;
    assert.ok(err, 'the call rejected');
    assert.match(err.message, /^git status timed out after 400ms$/);
    assert.ok(took < 20_000, `settled in ${took}ms (the grandchild sleeps 30 s)`);
    assert.ok(fs.existsSync(pidFile), 'the fake git started its grandchild before the limit (machine too loaded?)');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(pid > 1);
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    const survived = alive(pid);
    if (survived) process.kill(pid, 'SIGKILL');
    assert.equal(survived, false, 'the grandchild is gone');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a process that dies of SIGTERM while a git group is in flight takes the group with it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-group-sig-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const pidFile = path.join(dir, 'grandchild.pid');
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nwait\n`, { mode: 0o755 });
    const mod = pathToFileURL(path.join(import.meta.dirname, '..', 'src', 'gitTimeout.ts')).href;
    const script = `import { gitInGroup } from ${JSON.stringify(mod)}; gitInGroup(['status'], { timeout: 60000 }).catch(() => {}); console.log('started');`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = new Promise<string | null>((resolve) => child.on('close', (_c, sig) => resolve(sig)));
    await new Promise((r) => child.stdout.once('data', r));
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fs.existsSync(pidFile), 'the fake git started its grandchild');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(pid > 1 && alive(pid));
    child.kill('SIGTERM');
    assert.equal(await exited, 'SIGTERM', 'the process still dies of the signal');
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    const survived = alive(pid);
    if (survived) process.kill(pid, 'SIGKILL');
    assert.equal(survived, false, 'the grandchild is gone');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gitInGroup resolves a normal run and rejects a failing one with its exit code', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-group-ok-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const ok = await gitInGroup(['rev-parse', '--is-inside-work-tree'], { cwd: dir, ...gitTimeoutOpts() });
    assert.equal(String(ok.stdout).trim(), 'true');
    const bad = await gitInGroup(['rev-parse', '--verify', 'nope^{commit}'], { cwd: dir, ...gitTimeoutOpts() }).then(() => null, (e: { code?: unknown }) => e);
    assert.equal(bad?.code, 128);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gitInGroup puts a bounded stderr excerpt in the message of a failing run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-group-msg-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const run = (args: string[], extra: object = {}) =>
      gitInGroup(args, { cwd: dir, ...gitTimeoutOpts(), ...extra } as never).then(() => null, (e: Error & { stderr?: unknown }) => e);
    const short = await run(['checkout', 'no-such-branch']);
    assert.match(short?.message ?? '', /^git exited with 1: /);
    assert.match(short?.message ?? '', /pathspec 'no-such-branch' did not match/);
    const buf = await run(['checkout', 'no-such-branch'], { encoding: 'buffer' });
    assert.match(buf?.message ?? '', /pathspec 'no-such-branch' did not match/);
    const long = await run(['checkout', 'x'.repeat(3000)]);
    assert.match(long?.message ?? '', /^git exited with 128: fatal: failed to stat 'x+/);
    assert.ok((long?.message.length ?? 0) < 600, `message is bounded, got ${long?.message.length}`);
    assert.ok(String(long?.stderr).length > 3000, 'err.stderr is whole');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gitSyncInGroup kills the whole group at the limit: a grandchild holding stdout is gone and the call throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-group-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const pidFile = path.join(dir, 'grandchild.pid');
    const fake = path.join(bin, 'git');
    fs.writeFileSync(fake, `#!/bin/sh\n[ -n "$FAKE_GIT_WARM" ] && exit 0\nsleep 30 &\necho $! > "${pidFile}"\nwait\n`, { mode: 0o755 });
    execFileSync(fake, [], { env: { ...process.env, FAKE_GIT_WARM: '1' } });
    const t0 = Date.now();
    let err: (Error & { killed?: boolean; signal?: string }) | null = null;
    try {
      gitSyncInGroup(['ls-files'], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` }, ...gitTimeoutOpts(Infinity, 400) });
    } catch (e) { err = e as Error; }
    assert.ok(err, 'the call threw');
    assert.equal(err.killed, true);
    assert.equal(err.signal, 'SIGKILL');
    assert.ok(Date.now() - t0 < 20_000, `returned in ${Date.now() - t0}ms (the grandchild sleeps 30 s)`);
    assert.ok(fs.existsSync(pidFile), 'the fake git started its grandchild before the limit (machine too loaded?)');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(pid > 1);
    const deadline = Date.now() + 2000;
    while (alive(pid) && Date.now() < deadline) execFileSync('sleep', ['0.05']);
    const survived = alive(pid);
    if (survived) process.kill(pid, 'SIGKILL');
    assert.equal(survived, false, 'the grandchild is gone');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gitSyncInGroup returns stdout of a normal run and throws with the exit status on a failing one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-ok-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    assert.equal(gitSyncInGroup(['rev-parse', '--is-inside-work-tree'], { cwd: dir, ...gitTimeoutOpts() }).trim(), 'true');
    let err: (Error & { status?: number | null; killed?: boolean }) | null = null;
    try { gitSyncInGroup(['rev-parse', '--verify', 'nope^{commit}'], { cwd: dir, ...gitTimeoutOpts() }); } catch (e) { err = e as Error; }
    assert.ok(err, 'the call threw');
    assert.equal(err.status, 128);
    assert.notEqual(err.killed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('every git process src/ starts carries gitTimeoutOpts', () => {
  const src = path.join(import.meta.dirname, '..', 'src');
  const bare: string[] = [];
  for (const rel of fs.readdirSync(src, { recursive: true }) as string[]) {
    if (!rel.endsWith('.ts')) continue;
    const text = fs.readFileSync(path.join(src, rel), 'utf8');
    // The one named exception: the spawn inside gitInGroup's body, which enforces its required `timeout` on a timer of
    // its own. Any other bare git spawn, even elsewhere in gitTimeout.ts, or a second one in gitInGroup, is reported.
    const fnStart = rel === 'gitTimeout.ts' ? text.indexOf('export function gitInGroup(args: readonly string[], opts: GitGroupOpts): Promise<{ stdout: string | Buffer') : -1;
    const fnEnd = fnStart < 0 ? -1 : text.indexOf('\n}\n', fnStart);
    let allowed = 1;
    for (const m of text.matchAll(/\b(?:execFile|execFileSync|spawn|spawnSync|exec|execGit|execBuf)\(\s*'git'|(?<!function )\bgit(?:Sync)?InGroup\(/g)) {
      if (m[0].startsWith('spawn(') && fnStart >= 0 && m.index > fnStart && m.index < fnEnd && allowed-- > 0) continue;
      let depth = 0;
      let end = m.index + m[0].indexOf('(');
      do depth += text[end] === '(' ? 1 : text[end] === ')' ? -1 : 0; while (depth > 0 && ++end < text.length);
      if (!text.slice(m.index, end).includes('gitTimeoutOpts(')) bare.push(`${rel}:${text.slice(0, m.index).split('\n').length}`);
    }
    // The exception must be used: gitInGroup's spawn has to be found, written with the literal 'git'.
    if (rel === 'gitTimeout.ts' && allowed !== 0) bare.push(`${rel}: no spawn('git', ...) found inside gitInGroup`);
  }
  assert.deepEqual(bare, []);
});
