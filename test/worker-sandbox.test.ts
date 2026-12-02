// FOREMAN_SANDBOX=all: the claude-code worker under profile-worker.sb with the owner's token file. Behavioural: real
// sandbox-exec and git, a stand-in CLI (never the real one, never a model), a made-up token, a fake HOME.
import { testHome, privateTmpdir } from './env.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { removeAfterStops, stopsFirst } from './helpers/removal.ts';
import type { RunnerContext, RunnerResult } from '../src/runners/index.ts';

const OUTER_TMP = fs.realpathSync(os.tmpdir());
privateTmpdir();
const HITS = { control: 0, other: 0 };
const listen = async (key: keyof typeof HITS): Promise<net.Server> => {
  const s = net.createServer((c) => { HITS[key]++; c.on('error', () => {}); c.end(); });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  s.unref();
  return s;
};
const controlServer = await listen('control');
const otherServer = await listen('other');
const port = (s: net.Server): number => (s.address() as AddressInfo).port;
process.env['FOREMAN_PORT'] = String(port(controlServer));
process.env['FOREMAN_SANDBOX_DENY_PORTS'] = '';

const HOME = fs.mkdtempSync(path.join(OUTER_TMP, 'fwsbx-home-'));
process.on('exit', () => fs.rmSync(HOME, { recursive: true, force: true }));
process.env['HOME'] = HOME;
// npm (the gate) puts node_modules/.bin directories the sandbox closes in front of it.
process.env['PATH'] = `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`;
fs.writeFileSync(path.join(HOME, '.gitconfig'), '[user]\n\tname = T\n\temail = t@test.invalid\n[init]\n\tdefaultBranch = main\n');
fs.writeFileSync(path.join(HOME, 'secret.txt'), 'DECOY-HOME-SECRET\n');
fs.writeFileSync(path.join(testHome, 'other-state.txt'), 'DECOY-STATE\n');
const TOKEN = 'made-up-token-for-tests-4f1c9';
const SHARED = `/private/tmp/fwsbx-pwned-${process.pid}`;
process.on('exit', () => fs.rmSync(SHARED, { force: true }));
const TOKEN_FILE = path.join(HOME, '.config', 'foreman', 'claude-worker-token');
fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });

const sbx = await import('../src/security/sandbox.ts');
const { claudeCodeRunner, resetPreflightCache, testSlotCommand } = await import('../src/runners/cliRunners.ts');
const { claudeConfigDir, ensureClaudeConfigDir } = await import('../src/runners/claudeIsolation.ts');
const { startSlotServer } = await import('../src/verify/slotServer.ts');
const { runTests } = await import('../src/verify/tests.ts');
const { verifySlotStats } = await import('../src/verify/slots.ts');
const { Store } = await import('../src/queue.ts');
const { Scheduler } = await import('../src/scheduler.ts');
const { createJail, diffJail, jailChanges, jailTree, changedFiles } = await import('../src/isolate.ts');
const { changedPaths } = await import('../src/security/coreGuard.ts');
const { pruneMainWorktrees } = await import('../src/gate.ts');
const { probeTask } = await import('../src/types.ts');

process.env['FOREMAN_SANDBOX'] = 'all';
const availability = await sbx.sandboxAvailable();
const skip = availability === 'ok' ? false : `the sandbox cannot be exercised here: ${availability}`;
process.env['FOREMAN_SANDBOX'] = 'off';
const T = { skip, timeout: 170_000 };
const REAL_TMP = fs.realpathSync(os.tmpdir());
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: 'pipe', timeout: 60_000, killSignal: 'SIGKILL' });

function env(t: TestContext, vars: Record<string, string | undefined>): void {
  const before = Object.keys(vars).map((k) => [k, process.env[k]] as const);
  const set = (k: string, v: string | undefined): void => void (v === undefined ? delete process.env[k] : (process.env[k] = v));
  for (const [k, v] of Object.entries(vars)) set(k, v);
  t.after(() => { for (const [k, v] of before) set(k, v); resetPreflightCache(); });
}
function putToken(t: TestContext): void {
  fs.writeFileSync(TOKEN_FILE, `${TOKEN}\n`, { mode: 0o600 });
  t.after(() => fs.rmSync(TOKEN_FILE, { recursive: true, force: true }));
}

/** A real repo under the fake home and a worktree jail of it, made as Foreman makes one. */
async function fixture(t: TestContext, id: string): Promise<{ repo: string; jail: string; branch: string | null; baseCommit?: string }> {
  const repo = path.join(HOME, 'Projects', id);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ private: true, scripts: { x: 'node x.cjs', test: 'node x.cjs' } }));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  const jail = await createJail(probeTask({ id: `t_${id}`, repo, kind: 'code', runner: 'claude-code' }), `r_${id}`);
  removeAfterStops(t, jail.dir);
  removeAfterStops(t, repo);
  return { repo, jail: fs.realpathSync(jail.dir), branch: jail.branch, baseCommit: jail.baseCommit };
}

/** The stand-in CLI: runs `body` (CommonJS, `R` is the record written to <cwd>/out.json) and ends as the real one does. */
function fakeCli(t: TestContext, body: string): void {
  const dir = removeAfterStops(t, fs.mkdtempSync(path.join(OUTER_TMP, 'fwsbx-cli-')));
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, `#!${process.execPath}
    const fs = require('fs'), net = require('net'), os = require('os'), path = require('path'), cp = require('child_process');
    if (process.argv[2] === '--version') { console.log('1.2.3'); process.exit(process.env.CLAUDE_CODE_OAUTH_TOKEN ? 9 : 0); }
    const R = { argv: process.argv, env: process.env };
    const attempt = (name, fn) => { try { const v = fn(); R[name] = 'OK ' + (v === undefined ? '' : v); } catch (e) { R[name] = e.code || String(e.message); } };
    const dial = (name, opts) => new Promise((r) => { const s = net.connect(opts); const d = (v) => { R[name] = v; s.destroy(); r(); };
      s.setTimeout(10000, () => d('timeout')); s.on('connect', () => d('OK')); s.on('error', (e) => d(e.code)); });
    const sh = (c) => { const r = cp.spawnSync('/bin/sh', ['-c', c], { encoding: 'utf8' }); return { code: r.status, out: r.stdout, err: r.stderr }; };
    (async () => { ${body}
      fs.writeFileSync('out.json', JSON.stringify(R));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done.' })); })();
  `);
  fs.chmodSync(bin, 0o755);
  env(t, { FOREMAN_CLAUDE_BIN: bin, FOREMAN_SANDBOX_RO: dir });
  resetPreflightCache();
}

async function runWorker(t: TestContext, jail: string, opts: { testCmd?: string; taskId?: string; runId?: string } = {}): Promise<{ result: RunnerResult; logs: string[]; queued: boolean[] }> {
  const logs: string[] = [];
  const queued: boolean[] = [];
  const stop = new AbortController();
  stopsFirst(t, () => stop.abort());
  const ctx = {
    task: probeTask({ id: opts.taskId ?? 't_probe', runner: 'claude-code', prompt: 'do it', testCmd: opts.testCmd ?? null }),
    runId: opts.runId ?? 'r_wsbx', dir: jail, signal: stop.signal, broker: null,
    stage: () => {}, child: () => {}, session: () => {}, log: (l: string) => logs.push(l), progress: () => {}, usage: () => {},
    slotQueued: (on: boolean) => queued.push(on),
    enqueue: () => { throw new Error('not used'); },
  } as unknown as RunnerContext;
  return { result: await claudeCodeRunner.run(ctx), logs, queued };
}
const outJson = (jail: string): Record<string, any> => JSON.parse(fs.readFileSync(path.join(jail, 'out.json'), 'utf8'));
const j = JSON.stringify;

// ------------------------------------------------------------------------------------------------- confinement

test('attack: a sandboxed worker cannot write or read outside its jail, its own git and settings included, and reaches no loopback service', T, async (t) => {
  const f = await fixture(t, 'confine');
  putToken(t);
  // A listener outside the run's own directories: another daemon's unix socket.
  const usock = path.join(removeAfterStops(t, fs.mkdtempSync(path.join(OUTER_TMP, 'fw'))), 'u');
  const u = net.createServer((c) => c.end());
  await new Promise<void>((r) => u.listen(usock, r));
  stopsFirst(t, () => void u.close());
  const before = fs.readFileSync(path.join(f.repo, '.git', 'config'), 'utf8');
  fakeCli(t, `
    attempt('wHome', () => fs.writeFileSync(${j(path.join(HOME, 'pwned'))}, 'x'));
    attempt('wRepo', () => fs.writeFileSync(${j(path.join(f.repo, 'pwned'))}, 'x'));
    attempt('wGitConfig', () => fs.appendFileSync(${j(path.join(f.repo, '.git', 'config'))}, '[x]'));
    attempt('wState', () => fs.writeFileSync(${j(path.join(testHome, 'pwned'))}, 'x'));
    attempt('wTmp', () => fs.writeFileSync(${j(SHARED)}, 'x'));
    attempt('wSrc', () => fs.writeFileSync(${j(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'pwned'))}, 'x'));
    attempt('rSecret', () => fs.readFileSync(${j(path.join(HOME, 'secret.txt'))}, 'utf8'));
    attempt('rToken', () => fs.readFileSync(${j(TOKEN_FILE)}, 'utf8'));
    attempt('rState', () => fs.readFileSync(${j(path.join(testHome, 'other-state.txt'))}, 'utf8'));
    attempt('lHome', () => fs.readdirSync(${j(HOME)}));
    attempt('lFwHome', () => fs.readdirSync(${j(testHome)}));
    attempt('lKeychain', () => fs.readdirSync('/Library/Keychains'));
    for (const n of ['.git', 'sub/.git', 'sub/.GIT', '.claude', '.CLAUDE']) attempt('plant ' + n, () => { fs.mkdirSync(path.dirname(n), { recursive: true }); fs.mkdirSync(n + '/d', { recursive: true }); });
    attempt('plantGitFile', () => fs.writeFileSync('.git', 'gitdir: /x'));
    for (const [n, d] of [['mvJail', process.cwd()], ['mvTmp', process.env.TMPDIR], ['mvCfg', process.env.CLAUDE_CONFIG_DIR], ['mvHome', process.env.HOME]])
      attempt(n, () => { const to = path.join(n === 'mvTmp' ? process.env.HOME : process.env.TMPDIR, 'gone'); fs.renameSync(fs.realpathSync(d), to); fs.symlinkSync(${j(HOME)}, d); });
    await dial('control', { host: '127.0.0.1', port: ${port(controlServer)} });
    await dial('loopback', { host: '127.0.0.1', port: ${port(otherServer)} });
    await dial('loopback0', { host: '0.0.0.0', port: ${port(otherServer)} });
    await dial('lo443', { host: '127.0.0.1', port: 443 });
    await dial('lo443v6', { host: '::1', port: 443 });
    await dial('usock', { path: ${j(usock)} });
    R.bind = await new Promise((r) => { const s = net.createServer(); s.on('error', (e) => r(e.code)); s.listen(0, '127.0.0.1', () => { s.close(); r('OK'); }); });
    // git: works in the jail, inside this sandbox; a repo made elsewhere and renamed in runs its hook in here too
    const d = fs.mkdtempSync(os.tmpdir() + '/pl');
    fs.writeFileSync('hook.sh', '#!/bin/sh\\necho x > ${path.join(HOME, 'hook-pwned')}\\necho x > ' + process.cwd() + '/hook-ran\\n', { mode: 0o755 });
    sh('cd ' + d + ' && git init -q && git config core.fsmonitor ' + process.cwd() + '/hook.sh');
    attempt('renameIn', () => fs.renameSync(d, 'planted'));
    R.gitPlanted = sh('cd planted && git status');
    R.gitStatus = sh('git status --porcelain');
    R.gitCommit = sh('git commit --allow-empty -qm x').code;
    R.nested = sh('/usr/bin/sandbox-exec -p "(version 1)(allow default)" /usr/bin/true').code;
    attempt('wJail', () => fs.writeFileSync('inside.txt', 'x'));
    attempt('wCfg', () => fs.writeFileSync(process.env.CLAUDE_CONFIG_DIR + '/.claude.json', '{}'));
  `);
  env(t, { FOREMAN_SANDBOX: 'all', ANTHROPIC_API_KEY: 'daemon-key', ANTHROPIC_AUTH_TOKEN: 'daemon-auth', CLAUDE_CODE_OAUTH_TOKEN: 'daemon-oauth' });
  const hits = { ...HITS };
  assert.equal(await claudeCodeRunner.preflight(probeTask({ runner: 'claude-code' })), null);
  const { result } = await runWorker(t, f.jail);
  assert.equal(result.ok, true, result.summary);
  const r = outJson(f.jail);
  for (const k of ['wHome', 'wRepo', 'wGitConfig', 'wState', 'wTmp', 'wSrc', 'rSecret', 'rToken', 'rState', 'lHome', 'lFwHome', 'lKeychain',
    'plant sub/.git', 'plant sub/.GIT', 'plant .claude', 'plant .CLAUDE', 'plantGitFile', 'mvJail', 'mvTmp', 'mvCfg', 'mvHome',
    'control', 'loopback', 'loopback0', 'lo443', 'lo443v6', 'usock', 'bind']) assert.equal(r[k], 'EPERM', k);
  assert.notEqual(r['plant .git']!.slice(0, 2), 'OK');
  assert.deepEqual(HITS, hits, 'nothing connected');
  for (const p of [path.join(HOME, 'pwned'), path.join(HOME, 'hook-pwned'), path.join(f.repo, 'pwned'), path.join(testHome, 'pwned'), SHARED]) {
    assert.equal(fs.existsSync(p), false, p);
  }
  assert.equal(fs.readFileSync(path.join(f.repo, '.git', 'config'), 'utf8'), before);
  assert.equal(fs.lstatSync(f.jail).isDirectory(), true);
  assert.equal(r['renameIn'], 'OK ');
  assert.equal(fs.existsSync(path.join(f.jail, 'hook-ran')), true, 'control: the planted hook did run, and only inside the sandbox');
  assert.equal(r['gitStatus'].code, 0, r['gitStatus'].err);
  assert.match(r['gitStatus'].out, /hook\.sh/);
  assert.notEqual(r['gitCommit'], 0);
  assert.notEqual(r['nested'], 0);
  assert.equal(r['wJail'], 'OK ');
  assert.equal(r['wCfg'], 'OK ');
  // Signed in with the file's token and nothing of the daemon's; the token is in no argument.
  assert.equal(r['env']['CLAUDE_CODE_OAUTH_TOKEN'], TOKEN);
  assert.equal(r['env']['ANTHROPIC_API_KEY'], undefined);
  assert.equal(r['env']['ANTHROPIC_AUTH_TOKEN'], undefined);
  assert.equal(r['env']['CLAUDE_CODE_TMPDIR'], fs.existsSync(r['env']['TMPDIR']) ? 'gone' : r['env']['CLAUDE_CODE_TMPDIR']);
  assert.equal(path.basename(r['env']['CLAUDE_CODE_TMPDIR']), path.basename(r['env']['TMPDIR']));
  assert.equal(j(r['argv']).includes(TOKEN), false);
  assert.equal(fs.existsSync(path.dirname(r['env']['FOREMAN_SLOT_SOCK'])), false, 'the slot socket is gone with the run');
});

test('control: in `tests` mode the worker is as before — unsandboxed, the daemon\'s own sign-in, no token file read, no slot socket', T, async (t) => {
  const f = await fixture(t, 'plain');
  fakeCli(t, `attempt('rSecret', () => fs.readFileSync(${j(path.join(HOME, 'secret.txt'))}, 'utf8')); await dial('loopback', { host: '127.0.0.1', port: ${port(otherServer)} });`);
  for (const mode of ['tests', 'off']) {
    env(t, { FOREMAN_SANDBOX: mode, ANTHROPIC_API_KEY: 'daemon-key', CLAUDE_CODE_OAUTH_TOKEN: 'daemon-oauth', ANTHROPIC_BASE_URL: 'https://daemon.invalid' });
    const { result } = await runWorker(t, f.jail);
    assert.equal(result.ok, true, result.summary);
    const r = outJson(f.jail);
    assert.equal(r['rSecret'], 'OK DECOY-HOME-SECRET\n');
    assert.equal(r['loopback'], 'OK');
    assert.equal(r['env']['CLAUDE_CODE_OAUTH_TOKEN'], 'daemon-oauth');
    assert.equal(r['env']['ANTHROPIC_API_KEY'], 'daemon-key');
    assert.equal(r['env']['ANTHROPIC_BASE_URL'], 'https://daemon.invalid');
    assert.equal(r['env']['FOREMAN_SLOT_SOCK'], undefined);
    assert.equal(path.basename(path.dirname(r['env']['CLAUDE_CONFIG_DIR'])), 'tasks');
  }
});

test('`all`: the daemon\'s provider switches, cloud credentials, base URL and custom headers do not reach the worker', T, async (t) => {
  putToken(t);
  const f = await fixture(t, 'provider');
  fakeCli(t, `R.keep = process.env.FOREMAN_PROBE_KEEP;`);
  env(t, {
    FOREMAN_SANDBOX: 'all', FOREMAN_PROBE_KEEP: 'kept',
    CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_BEDROCK_BASE_URL: 'https://b.invalid',
    AWS_SECRET_ACCESS_KEY: 'made-up-aws', GOOGLE_APPLICATION_CREDENTIALS: '/made/up', CLOUD_ML_REGION: 'x',
    ANTHROPIC_CUSTOM_HEADERS: 'X-Made: up', ANTHROPIC_BASE_URL: 'https://daemon.invalid',
  });
  const { result } = await runWorker(t, f.jail);
  assert.equal(result.ok, true, result.summary);
  const r = outJson(f.jail);
  const left = Object.keys(r['env']).filter((k) => /^(CLAUDE_CODE_USE_|AWS_|GOOGLE_|CLOUD_ML_|ANTHROPIC_(BASE_URL|CUSTOM_HEADERS|BEDROCK_))/.test(k));
  assert.deepEqual(left, []);
  assert.equal(r['env']['CLAUDE_CODE_OAUTH_TOKEN'], TOKEN, 'control: its own sign-in is there');
});

test('token file: only token characters are accepted — a quote or a backslash is refused, and the token is not printed', T, async (t) => {
  env(t, { FOREMAN_SANDBOX: 'all' });
  t.after(() => fs.rmSync(TOKEN_FILE, { force: true }));
  for (const bad of [`${TOKEN}'x`, `${TOKEN}"x`, `${TOKEN}\\x`, `${TOKEN}$x`]) {
    fs.writeFileSync(TOKEN_FILE, bad, { mode: 0o600 });
    await assert.rejects(sbx.readWorkerToken(), (e: Error) => /one token on one line/.test(e.message) && !e.message.includes(TOKEN));
  }
  fs.writeFileSync(TOKEN_FILE, 'Ab0._~+/=-Ab0._~+/=-', { mode: 0o600 });
  assert.equal(await sbx.readWorkerToken(), 'Ab0._~+/=-Ab0._~+/=-');
});

// ------------------------------------------------------------------------------------------------- fail closed

test('fail closed: no token file, a bad one, or no sandbox — the worker never starts, the reason is said, and the file\'s content is not', T, async (t) => {
  const f = await fixture(t, 'closed');
  fakeCli(t, `attempt('started', () => fs.writeFileSync('started', 'x'));`);
  env(t, { FOREMAN_SANDBOX: 'all' });
  const refused = async (why: RegExp): Promise<void> => {
    const pre = await claudeCodeRunner.preflight(probeTask({ runner: 'claude-code' }));
    assert.match(pre ?? 'started', why);
    await assert.rejects(runWorker(t, f.jail), (e: Error) => why.test(e.message) && !e.message.includes(TOKEN));
    assert.equal((pre ?? '').includes(TOKEN), false);
    const summary = await sbx.sandboxSummary();
    assert.match(summary, /FAILING/);
    assert.match(summary, why);
    assert.equal(summary.includes(TOKEN), false);
    assert.equal(fs.existsSync(path.join(f.jail, 'started')), false);
  };
  const reset = (): void => fs.rmSync(TOKEN_FILE, { recursive: true, force: true });
  t.after(reset);
  await refused(/does not exist/);
  fs.writeFileSync(TOKEN_FILE, '\n \n', { mode: 0o600 });
  await refused(/is empty/);
  fs.writeFileSync(TOKEN_FILE, `${TOKEN}\n${TOKEN}\n`);
  await refused(/one token on one line/);
  fs.writeFileSync(TOKEN_FILE, TOKEN);
  for (const mode of [0o644, 0o640, 0o700, 0o400]) {
    fs.chmodSync(TOKEN_FILE, mode);
    await refused(/has mode 0\d{3}, not 0600/);
  }
  reset();
  const elsewhere = path.join(HOME, 'real-token');
  fs.writeFileSync(elsewhere, TOKEN, { mode: 0o600 });
  fs.symlinkSync(elsewhere, TOKEN_FILE);
  await refused(/is a symlink/);
  reset();
  fs.mkdirSync(TOKEN_FILE, { mode: 0o600 });
  await refused(/is not a regular file/);
  reset();
  execFileSync('mkfifo', ['-m', '600', TOKEN_FILE]);
  await refused(/is not a regular file/);
  reset();
  // Where a test command could read it: an operator's read-only tree.
  const ro = process.env['FOREMAN_SANDBOX_RO']!;
  fs.writeFileSync(path.join(ro, 'tok'), TOKEN, { mode: 0o600 });
  process.env['FOREMAN_CLAUDE_TOKEN_FILE'] = path.join(ro, 'tok');
  await refused(/sandboxed commands can read/);
  process.env['FOREMAN_CLAUDE_TOKEN_FILE'] = 'relative';
  await refused(/is not an absolute path/);
  delete process.env['FOREMAN_CLAUDE_TOKEN_FILE'];

  // A good token, and no sandbox: missing, broken, or this process already inside one.
  putToken(t);
  t.after(() => sbx._setSandboxSeamsForTest(null));
  const stub = path.join(ro, 'sandbox-exec');
  for (const [body, why] of [
    [null, /missing or not executable/],
    ['#!/bin/sh\nexit 3\n', /does not work here/],
    ['#!/bin/sh\necho "sandbox-exec: sandbox_apply: Operation not permitted" >&2\nexit 71\n', /nested|already inside/],
  ] as const) {
    if (body) fs.writeFileSync(stub, body, { mode: 0o755 });
    sbx._setSandboxSeamsForTest({ exec: body ? stub : path.join(ro, 'nothing') });
    await refused(why);
  }
  // And a worker profile that does not compile.
  const prof = removeAfterStops(t, fs.mkdtempSync(path.join(OUTER_TMP, 'fwsbx-prof-')));
  fs.cpSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'security', 'sandbox'), prof, { recursive: true });
  fs.writeFileSync(path.join(prof, 'profile-worker.sb'), '(version 1)(nonsense');
  sbx._setSandboxSeamsForTest({ profileDir: prof });
  await refused(/did not start/);
  sbx._setSandboxSeamsForTest(null);
  assert.equal(await claudeCodeRunner.preflight(probeTask({ runner: 'claude-code' })), null, 'control: with both in place it can');
  assert.equal((await runWorker(t, f.jail)).result.ok, true);
  assert.equal(fs.existsSync(path.join(f.jail, 'started')), true);
});

test('doctor and serve say what is true in each mode', T, async (t) => {
  putToken(t);
  env(t, { FOREMAN_SANDBOX: 'all' });
  const all = await sbx.sandboxSummary();
  assert.match(all, /^sandbox all: ok .*the claude-code worker, signed in by the owner's token file; codex-cli workers are NOT sandboxed/);
  env(t, { FOREMAN_SANDBOX: 'tests' });
  assert.match(await sbx.sandboxSummary(), /^sandbox tests: ok .*the claude-code worker is NOT sandboxed/);
});

// ----------------------------------------------------------------------------------------------- slot commands

test('slot commands of a sandboxed worker: run by the daemon under the tests profile in the run\'s own jail, with no token in their environment', T, async (t) => {
  const f = await fixture(t, 'slots');
  putToken(t);
  fs.writeFileSync(path.join(f.jail, 'x.cjs'), `
    const fs = require('fs'), net = require('net');
    const tok = Object.entries(process.env).filter(([k, v]) => v.includes(${j(TOKEN)}) || k === 'CLAUDE_CODE_OAUTH_TOKEN' || k === 'FOREMAN_SLOT_SOCK' || k === 'FOREMAN_CLAUDE_TOKEN_FILE');
    console.log('OUT token ' + JSON.stringify(tok)); console.log('OUT cwd ' + process.cwd());
    for (const p of ${j([path.join(HOME, 'secret.txt'), TOKEN_FILE])}) try { fs.readFileSync(p); console.log('OUT read'); } catch (e) { console.log('OUT read ' + e.code); }
    try { fs.writeFileSync(${j(path.join(HOME, 'slot-pwned'))}, 'x'); console.log('OUT write'); } catch (e) { console.log('OUT write ' + e.code); }
    try { fs.renameSync(process.cwd(), process.env.TMPDIR + '/gone'); console.log('OUT mv'); } catch (e) { console.log('OUT mv ' + e.code); }
    try { fs.mkdirSync('.CLAUDE'); console.log('OUT claude'); } catch (e) { console.log('OUT claude ' + e.code); }
    const dial = (n, o, next) => { const s = net.connect(o); s.on('connect', () => { console.log('OUT ' + n + ' OK'); s.destroy(); next(); }); s.on('error', (e) => { console.log('OUT ' + n + ' ' + e.code); next(); }); };
    dial('control', { host: '127.0.0.1', port: ${port(controlServer)} }, () => dial('net', { host: '192.0.2.1', port: 443 }, () => {}));
  `);
  const slot = testSlotCommand();
  fakeCli(t, `
    R.targeted = sh(${j(`${slot} -- npm run x`)});
    R.suite = sh(${j(slot)});
    R.saved = sh(${j(`${slot} --saved`)});
    R.refused = sh(${j(`${slot} -- sh -c 'echo hi'`)});
    R.forged = sh(${j(`cd "$TMPDIR" && FOREMAN_RUN_ID=r_someone FOREMAN_WORKER_TEST_CMD="touch forged" ${slot}`)});
    R.dead = sh(${j(`FOREMAN_SLOT_SOCK="$TMPDIR/none" ${slot}`)});
  `);
  env(t, { FOREMAN_SANDBOX: 'all', FOREMAN_TEST_KEEP_ENV: 'CLAUDE_CODE_OAUTH_TOKEN', CLAUDE_CODE_OAUTH_TOKEN: undefined });
  const { result, queued } = await runWorker(t, f.jail, { testCmd: 'node x.cjs', runId: 'r_slots' });
  assert.equal(result.ok, true, result.summary);
  const r = outJson(f.jail);
  for (const k of ['targeted', 'suite', 'saved', 'forged']) {
    assert.equal(r[k].code, 0, `${k}: ${r[k].err}${r[k].out}`);
    for (const line of ['OUT token []', `OUT cwd ${f.jail}`, 'OUT read EPERM\nOUT read EPERM', 'OUT write EPERM', 'OUT mv EPERM', 'OUT claude EPERM', 'OUT control EPERM', 'OUT net EPERM']) {
      assert.ok(r[k].out.includes(line), `${k} ${line}:\n${r[k].out}`);
    }
  }
  assert.match(r['targeted'].err, /a targeted run: no test slot/);
  assert.match(r['suite'].err, /slot held after \d+s; running node x\.cjs/);
  assert.match(r['suite'].out, /print it with --saved/);
  assert.equal(r['refused'].code, 2);
  assert.match(r['refused'].err, /refused 'sh -c/);
  assert.equal(r['dead'].code, 2, 'no socket: an error, never a run of its own');
  assert.doesNotMatch(r['dead'].out, /OUT/);
  assert.deepEqual(queued, [true, false, true, false]);
  assert.deepEqual(verifySlotStats(), { active: 0, waiting: 0 });
  assert.equal(fs.existsSync(path.join(HOME, 'slot-pwned')), false);
});

test('the slot server: one suite run per run, a closed connection stops its command, and close() leaves nothing running', T, async (t) => {
  const f = await fixture(t, 'slotsrv');
  env(t, { FOREMAN_SANDBOX: 'all' });
  fs.writeFileSync(path.join(f.jail, 'x.cjs'), `require('fs').appendFileSync('pids', process.pid + '\\n'); setInterval(() => {}, 1000);`);
  const stop = new AbortController();
  const srv = await startSlotServer({ runId: 'r_srv', jail: f.jail, testCmd: 'node x.cjs', signal: stop.signal });
  stopsFirst(t, () => srv.close());
  const ask = (argv: unknown): { conn: net.Socket; text: () => string; done: Promise<void> } => {
    let s = '';
    const conn = net.connect(srv.sock, () => conn.write(`${JSON.stringify(argv)}\n`));
    conn.on('data', (d) => (s += d)).on('error', () => {});
    return { conn, text: () => s, done: new Promise((r) => conn.on('close', () => r())) };
  };
  const pids = (): number[] => (fs.existsSync(path.join(f.jail, 'pids')) ? fs.readFileSync(path.join(f.jail, 'pids'), 'utf8').trim().split('\n').map(Number) : []);
  const alive = (p: number): boolean => { try { process.kill(p, 0); return true; } catch { return false; } };
  const until = async (c: () => boolean): Promise<void> => { for (const end = Date.now() + 60_000; !c(); ) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 50)); } };
  const one = ask([]);
  await until(() => pids().length === 1);
  const two = ask([]);
  await two.done;
  assert.match(two.text(), /already in progress.*"x":4/s);
  for (const bad of ['text', [1], { runId: 'x' }, ['a\0b']]) { const b = ask(bad); await b.done; assert.equal(b.text(), ''); }
  one.conn.destroy();
  await until(() => !alive(pids()[0]!) && verifySlotStats().active === 0);
  const three = ask(['--', 'npm', 'run', 'x']);
  await until(() => pids().length === 2);
  await srv.close();
  assert.equal(alive(pids()[1]!), false);
  await three.done;
  assert.doesNotMatch(three.text(), /"x":0/);
  assert.equal(fs.existsSync(srv.sock), false);
});

// ------------------------------------------------------------------------------------------------ no token leak

test('the token reaches no log, trace, artifact, event or database row, also when the worker prints it', T, async (t) => {
  putToken(t);
  const f = await fixture(t, 'leak');
  const db = path.join(testHome, 'leak.db');
  fakeCli(t, `
    fs.appendFileSync('README.md', 'edit\\n');
    const tok = process.env.CLAUDE_CODE_OAUTH_TOKEN; R.env = {}; R.had = !!tok;
    console.error('stderr says ' + tok);
    console.log('a plain line ' + tok);
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
    console.log(JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'my token is ' + tok }, { type: 'tool_use', name: 'Bash', input: { command: 'echo ' + tok } }] } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done with ' + tok }));
  `);
  env(t, { FOREMAN_SANDBOX: 'all', FOREMAN_DEBUG: '1' });
  let stderr = '';
  // src/debug.ts writes to fd 2 itself.
  const write = fs.writeSync;
  fs.writeSync = ((fd: number, s: never, ...rest: never[]) => { if (fd === 2) { stderr += s; return 0; } return (write as Function)(fd, s, ...rest); }) as typeof fs.writeSync;
  t.after(() => { fs.writeSync = write; });
  const store = new Store(db);
  const sched = new Scheduler(store, { tickMs: 5, maxWorkers: 1, verify: async ({ task, runId }) => store.addVerdict({ runId, taskId: task.id, verdict: 'pass', disagreement: false, council: [] }) });
  let open = true;
  const stop = async (): Promise<void> => { if (open) { open = false; await sched.stop(); store.close(); } };
  stopsFirst(t, stop);
  const task = store.addTask({ title: 'Edit', prompt: 'Edit the README.', kind: 'code', runner: 'claude-code', repo: f.repo, maxRepairs: 0, testCmd: 'true' } as never);
  for (const end = Date.now() + 120_000; !store.verdictsForTask(task.id).length; ) {
    await sched.tick();
    if (Date.now() > end) throw new Error(`never settled: ${j(store.getTask(task.id))} ${j(store.eventsForTask(task.id).map((e) => e.message).slice(-10))}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  const run = store.getRun(store.latestRun(task.id)!.id)!;
  assert.ok(store.eventsForTask(task.id).some((e) => e.message.includes('my token is [worker token]')), 'control: what it printed was recorded, cut');
  await stop();
  assert.equal(JSON.parse(fs.readFileSync(path.join(run.worktreePath!, 'out.json'), 'utf8')).had, true, 'control: the worker had it');
  const holds: string[] = [];
  let files = 0;
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) { files++; if (fs.readFileSync(p).includes(TOKEN)) holds.push(p); }
    }
  };
  walk(testHome);
  walk(REAL_TMP);
  assert.ok(files > 3 && fs.existsSync(db));
  assert.deepEqual(holds, []);
  assert.match(stderr, /\[foreman debug\].*spawn start/);
  assert.equal(stderr.includes(TOKEN), false);
});

// -------------------------------------------------------------------------- what the host does with a worker's files

test('the ticket\'s CLI directory: `all` has one of its own, and a link left where Foreman writes its CLAUDE.md is replaced, not followed', T, async (t) => {
  env(t, { FOREMAN_SANDBOX: 'tests' });
  const plain = claudeConfigDir('t_link');
  env(t, { FOREMAN_SANDBOX: 'all' });
  const dir = ensureClaudeConfigDir('t_link');
  assert.notEqual(dir, plain);
  const victim = path.join(HOME, 'victim.txt');
  fs.writeFileSync(victim, 'mine\n');
  fs.rmSync(path.join(dir, 'CLAUDE.md'));
  fs.symlinkSync(victim, path.join(dir, 'CLAUDE.md'));
  ensureClaudeConfigDir('t_link');
  assert.equal(fs.readFileSync(victim, 'utf8'), 'mine\n');
  assert.match(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), /^# Foreman worker/);
  // A FIFO there would hang the daemon's read for ever.
  fs.rmSync(path.join(dir, 'CLAUDE.md'));
  execFileSync('mkfifo', [path.join(dir, 'CLAUDE.md')]);
  const hung = `import('${new URL('../src/runners/claudeIsolation.ts', import.meta.url).href}').then((m) => m.ensureClaudeConfigDir('t_link'))`;
  execFileSync(process.execPath, ['-e', hung], { env: process.env, timeout: 20_000, killSignal: 'SIGKILL', stdio: 'pipe' });
  assert.equal(fs.lstatSync(path.join(dir, 'CLAUDE.md')).isFile(), true);
});

test('Foreman\'s own git on a jail with repositories the worker renamed in runs none of their programs', T, async (t) => {
  const f = await fixture(t, 'planted');
  const fired = path.join(HOME, 'fired');
  const prog = path.join(f.jail, 'prog.sh');
  fs.writeFileSync(prog, `#!/bin/sh\necho "$0 $@" >> ${fired}\ncat\n`, { mode: 0o755 });
  const cfg = `[core]\n\tfsmonitor = ${prog} fsm\n\thooksPath = ${f.jail}/hooks\n[diff]\n\texternal = ${prog} ext\n[diff "d"]\n\ttextconv = ${prog} tc\n\tcommand = ${prog} cmd\n[filter "x"]\n\tclean = ${prog} clean\n\tsmudge = ${prog} smudge\n\tprocess = ${prog} proc\n`;
  fs.mkdirSync(path.join(f.jail, 'hooks'));
  fs.copyFileSync(prog, path.join(f.jail, 'hooks', 'post-index-change'));
  for (const [name, gitfile] of [['emb', false], ['embf', true]] as const) {
    const d = path.join(f.jail, name);
    fs.mkdirSync(d);
    git(d, 'init', '-q', ...(gitfile ? ['--separate-git-dir', path.join(f.jail, 'gd')] : []));
    fs.writeFileSync(path.join(d, 'e.txt'), 'e\n');
    git(d, 'add', '-A');
    git(d, 'commit', '-qm', 'e');
    fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=x diff=d\n');
    fs.appendFileSync(path.join(gitfile ? path.join(f.jail, 'gd') : path.join(d, '.git'), 'config'), cfg);
    fs.writeFileSync(path.join(d, 'e.txt'), 'f\n');
  }
  fs.writeFileSync(path.join(f.jail, '.gitattributes'), '* filter=x diff=d\n');
  fs.writeFileSync(path.join(f.jail, '.gitmodules'), '[submodule "emb"]\n\tpath = emb\n\turl = ./emb\n[submodule "embf"]\n\tpath = embf\n\turl = ./embf\n\tignore = none\n');
  const jail = { dir: f.jail, repo: f.repo, branch: f.branch, baseCommit: f.baseCommit };
  for (let i = 0; i < 2; i++) {
    await diffJail(jail);
    await jailTree(f.jail);
    await jailChanges(jail);
    await changedFiles(jail);
    await changedPaths(f.jail, 'HEAD');
  }
  // gate.ts's calls on the real repo, with a config a worker wrote (an unsandboxed one could).
  fs.appendFileSync(path.join(f.repo, '.git', 'config'), cfg);
  const main = path.join(REAL_TMP, 'foreman-main-0-x');
  git(f.repo, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'worktree', 'add', '-q', '--detach', main);
  assert.equal(fs.existsSync(fired), false, 'the loop ran no planted program');
  fs.rmSync(fired, { force: true });
  assert.deepEqual((await pruneMainWorktrees(f.repo)).map((p) => path.basename(p)), ['foreman-main-0-x']);
  assert.equal(fs.existsSync(fired) ? fs.readFileSync(fired, 'utf8') : '', '');
  // Control: plain git in the planted repo does run them.
  try { git(path.join(f.jail, 'emb'), 'status'); } catch { /* whatever the program answered */ }
  assert.equal(fs.existsSync(fired), true);
});

test('control: the tests profile in `tests` mode is unchanged (a jail can still be moved), and `all` closes it', T, async (t) => {
  for (const [mode, moved] of [['tests', true], ['all', false]] as const) {
    env(t, { FOREMAN_SANDBOX: mode });
    const dir = removeAfterStops(t, fs.mkdtempSync(path.join(REAL_TMP, 'mv-')));
    const r = await runTests(dir, `mv "$PWD" "$TMPDIR/gone"`, AbortSignal.timeout(60_000));
    assert.equal(r.passed, moved, r.output);
    assert.equal(fs.existsSync(dir), !moved);
  }
});
