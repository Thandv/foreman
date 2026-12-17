import { scratchDir } from './env.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../src/queue.ts';
import { applyApproval as approveChecked } from '../src/gate.ts';
import { Scheduler } from '../src/scheduler.ts';
import { acceptingGitChanges } from './helpers/tripwire.ts';

const applyApproval = acceptingGitChanges(approveChecked);
const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.ts');
const TREE = 'b'.repeat(40);
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

/** A scratch home whose DB holds one ticket, with a run when `withRun`. */
function home(withRun: boolean) {
  const dir = scratchDir('foreman-attach-');
  const db = path.join(dir, 'foreman.db');
  const store = new Store(db);
  const t = store.addTask({ title: 'ticket', prompt: 'x', kind: 'code', runner: 'shell' });
  const run = withRun ? store.startRun(t.id) : null;
  store.close();
  return { dir, db, id: t.id, runId: run?.id ?? '' };
}

function cli(h: { dir: string; db: string }, argv: string[], env: Record<string, string | undefined> = {}) {
  const r = spawnSync(process.execPath, [CLI, ...argv], {
    encoding: 'utf8',
    env: { ...process.env, FOREMAN_HOME: h.dir, FOREMAN_DB: h.db, FOREMAN_RUN_ID: undefined, FOREMAN_INDEPENDENT_REVIEW: undefined, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** The independent-review rows in the DB and the record files in the home. */
function recorded(h: { dir: string; db: string; id: string }): { rows: number; files: string[] } {
  const store = new Store(h.db);
  try {
    const rows = store.artifactsForTask(h.id).filter((a) => a.type === 'independent-review').length;
    const root = path.join(h.dir, 'artifacts');
    const files = fs.existsSync(root) ? fs.readdirSync(root).filter((f) => f.includes('.independent-review.')) : [];
    return { rows, files };
  } finally { store.close(); }
}

test('attach-review records a fix verdict: prints the line, one row, and a file holding the verdict and tree', () => {
  const h = home(true);
  const r = cli(h, ['attach-review', h.id, '--verdict', 'fix', '--tree', TREE]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `recorded: independent review fix for tree ${TREE} on run ${h.runId}\n`);
  const store = new Store(h.db);
  try {
    const rows = store.artifactsForTask(h.id).filter((a) => a.type === 'independent-review');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.runId, h.runId);
    const rec = JSON.parse(fs.readFileSync(rows[0]!.path, 'utf8'));
    assert.equal(rec.verdict, 'fix');
    assert.equal(rec.tree, TREE);
  } finally { store.close(); }
});

test('attach-review refuses bad input, an unknown task, no run and a missing value: non-zero, no row, no file', () => {
  const h = home(true);
  const bare = home(false);
  const cases: Array<[string, { dir: string; db: string; id: string }, string[]]> = [
    ['bad verdict', h, ['attach-review', h.id, '--verdict', 'maybe', '--tree', TREE]],
    ['short tree', h, ['attach-review', h.id, '--verdict', 'land', '--tree', 'b'.repeat(39)]],
    ['uppercase tree', h, ['attach-review', h.id, '--verdict', 'land', '--tree', 'B'.repeat(40)]],
    ['unknown task', h, ['attach-review', 't_nosuch', '--verdict', 'land', '--tree', TREE]],
    ['no run', bare, ['attach-review', bare.id, '--verdict', 'land', '--tree', TREE]],
    ['verdict with no value', h, ['attach-review', h.id, '--verdict', '--tree', TREE]],
    ['tree with no value', h, ['attach-review', h.id, '--verdict', 'land', '--tree']],
    ['no verdict flag', h, ['attach-review', h.id, '--tree', TREE]],
  ];
  for (const [name, who, argv] of cases) {
    const r = cli(who, argv);
    assert.notEqual(r.code, 0, `${name}: ${r.out}`);
    assert.ok(r.err.trim().length > 0, `${name} says why`);
    assert.deepEqual(recorded(who), { rows: 0, files: [] }, name);
  }
});

test('attach-review inside a worker run exits 2 with the ledger guard message and records nothing', () => {
  const h = home(true);
  const r = cli(h, ['attach-review', h.id, '--verdict', 'land', '--tree', TREE], { FOREMAN_RUN_ID: 'r_x' });
  assert.equal(r.code, 2);
  assert.match(r.err, /worker ledger guard/);
  assert.deepEqual(recorded(h), { rows: 0, files: [] });
});

test('a ticket held with H4 under required lands after attach-review --verdict land for its reviewed tree', async () => {
  const before = process.env['FOREMAN_INDEPENDENT_REVIEW'];
  const postBefore = process.env['FOREMAN_POSTMERGE_CHECK'];
  process.env['FOREMAN_INDEPENDENT_REVIEW'] = 'required';
  process.env['FOREMAN_POSTMERGE_CHECK'] = 'off';
  const dir = fs.realpathSync(scratchDir('foreman-attach-repo-'));
  const h = { dir: scratchDir('foreman-attach-home-'), db: '' };
  h.db = path.join(h.dir, 'foreman.db');
  git(dir, 'init', '-q'); git(dir, 'config', 'user.email', 't@e.x'); git(dir, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
  const store = new Store(h.db);
  const sched = new Scheduler(store, { tickMs: 5, verifyEnabled: false, maxWorkers: 1 });
  try {
    const t = store.addTask({
      title: 'ticket', prompt: "printf 'TICKET\\n' > a.txt", kind: 'code', runner: 'shell',
      repo: dir, testCmd: 'test -f a.txt', maxAttempts: 1, gate: 'owner',
    });
    await sched.drain(30_000);
    const run = store.latestRun(t.id)!;
    store.addVerdict({ runId: run.id, taskId: t.id, verdict: 'pass', disagreement: false, council: [] });
    const head = git(dir, 'rev-parse', 'HEAD');
    const held = await applyApproval(store, t.id, { source: 'human' });
    assert.equal(held.merge.merged, false);
    assert.match(held.merge.reason, /^independent review: required and none attached; /);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head);

    const r = cli(h, ['attach-review', t.id, '--verdict', 'land', '--tree', run.reviewedTree!], { FOREMAN_INDEPENDENT_REVIEW: 'required' });
    assert.equal(r.code, 0, r.err);
    const out = await applyApproval(store, t.id, { source: 'human' });
    assert.equal(out.merge.merged, true, out.merge.reason);
    assert.notEqual(git(dir, 'rev-parse', 'HEAD'), head);
  } finally {
    if (before === undefined) delete process.env['FOREMAN_INDEPENDENT_REVIEW']; else process.env['FOREMAN_INDEPENDENT_REVIEW'] = before;
    if (postBefore === undefined) delete process.env['FOREMAN_POSTMERGE_CHECK']; else process.env['FOREMAN_POSTMERGE_CHECK'] = postBefore;
    await sched.stop();
    store.close();
  }
});
