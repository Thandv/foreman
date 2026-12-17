import { scratchDir } from './env.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.ts';
import { Store } from '../src/queue.ts';
import { applyApproval as approveChecked, hardHumanReason, ownerGate, reviewHolds } from '../src/gate.ts';
import { Scheduler } from '../src/scheduler.ts';
import { independentReviewCheck, recordIndependentReview } from '../src/verify/independentReview.ts';
import { acceptingGitChanges } from './helpers/tripwire.ts';

const applyApproval = acceptingGitChanges(approveChecked);
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const WRONG = 'a'.repeat(40);

function repo(files: Record<string, string>): string {
  const dir = fs.realpathSync(scratchDir('foreman-indep-'));
  git(dir, 'init', '-q'); git(dir, 'config', 'user.email', 't@e.x'); git(dir, 'config', 'user.name', 'T');
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
  return dir;
}

/** The test/landing.test.ts reviewed() pattern, opted in to the owner gate and carrying a passing review. */
async function reviewed() {
  process.env['FOREMAN_POSTMERGE_CHECK'] = 'off';
  process.env['FOREMAN_INDEPENDENT_REVIEW'] = 'required';
  const dir = repo({ 'a.txt': 'one\n' });
  const store = new Store(':memory:');
  const sched = new Scheduler(store, { tickMs: 5, verifyEnabled: false, maxWorkers: 1 });
  const t = store.addTask({
    title: 'ticket', prompt: "printf 'TICKET\\n' > a.txt; printf 'new\\n' > new.txt", kind: 'code', runner: 'shell',
    repo: dir, testCmd: 'test -f a.txt', maxAttempts: 1, gate: 'owner',
  });
  await sched.drain(30_000);
  const first = store.latestRun(t.id)!;
  store.addVerdict({ runId: first.id, taskId: t.id, verdict: 'pass', disagreement: false, council: [] });
  const done = async (): Promise<void> => {
    delete process.env['FOREMAN_POSTMERGE_CHECK'];
    delete process.env['FOREMAN_INDEPENDENT_REVIEW'];
    await sched.stop();
    store.close();
  };
  const f = { dir, store, id: t.id, head: git(dir, 'rev-parse', 'HEAD'), done };
  return { ...f, task: () => store.getTask(t.id)!, run: () => store.latestRun(t.id)!, tree: first.reviewedTree! };
}
type F = Awaited<ReturnType<typeof reviewed>>;

const holdOf = (f: F): string | null => hardHumanReason(f.task(), f.run(), reviewHolds(f.store, f.id));
const attach = (f: F, verdict: string, tree: string = f.tree): void => { recordIndependentReview(f.store, f.id, { verdict, tree }); };
const rowOf = (f: F) => f.store.artifactsForTask(f.id).filter((a) => a.type === 'independent-review').at(-1)!;
/** Distinct created_at without sleeping: row i gets time i. */
const stamp = (f: F): void => {
  f.store.artifactsForTask(f.id).filter((a) => a.type === 'independent-review')
    .forEach((a, i) => f.store.db.prepare('UPDATE artifacts SET created_at = ? WHERE id = ?').run(1000 + i, a.id));
};

async function assertHeld(f: F, why: RegExp, acceptTree?: string): Promise<void> {
  if (!acceptTree) assert.match(holdOf(f) ?? '', /^independent review: /);
  const out = await applyApproval(f.store, f.id, acceptTree ? { source: 'human', acceptTree } : { source: 'human' });
  assert.equal(out.merge.merged, false, out.merge.reason);
  assert.match(out.merge.reason, why);
  assert.equal(f.task().status, 'awaiting-approval');
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.head, 'main is unchanged');
}

test('H1: a fix or reject verdict holds the landing, and the reason names it', async () => {
  const f = await reviewed();
  try {
    attach(f, 'fix');
    await assertHeld(f, /^independent review: the independent review says fix; foreman attach-review /);
    attach(f, 'reject'); stamp(f);
    await assertHeld(f, /^independent review: the independent review says reject; /);
  } finally { await f.done(); }
});

test('H2: a verdict for another tree, or no reviewed tree to match, holds', async () => {
  const f = await reviewed();
  try {
    attach(f, 'land', WRONG);
    await assertHeld(f, new RegExp(`^independent review: it reviewed tree ${WRONG}, not ${f.tree}; `));
    attach(f, 'land'); stamp(f);
    f.store.setRunMeta(f.run().id, { reviewedTree: null });
    assert.match(holdOf(f) ?? '', /^independent review: there is no reviewed tree to compare against; /);
  } finally { await f.done(); }
});

test('H3: a record that is deleted, not JSON, or edited after it was attached holds', async () => {
  const f = await reviewed();
  try {
    attach(f, 'land');
    const file = rowOf(f).path;
    const good = fs.readFileSync(file, 'utf8');
    assert.equal(holdOf(f), null, 'a good record clears it');

    fs.rmSync(file);
    await assertHeld(f, /^independent review: the record is missing or unreadable; /);

    fs.writeFileSync(file, 'not json at all');
    await assertHeld(f, /^independent review: the record was changed after it was attached; /);

    fs.writeFileSync(file, good.replace('"land"', '"land" '));
    await assertHeld(f, /^independent review: the record was changed after it was attached; /);

    fs.writeFileSync(file, good);
    assert.equal(holdOf(f), null, 'put back, it is the record again');
  } finally { await f.done(); }
});

/** A record whose row carries its true sha256, so only the record's content decides. */
const forge = (f: F, body: string): void => {
  const file = path.join(path.dirname(rowOf(f).path), `${f.run().id}.forged.${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, body);
  const hex = createHash('sha256').update(body).digest('hex');
  f.store.addArtifact({ runId: f.run().id, taskId: f.id, type: 'independent-review', path: file, summary: `independent review: forged; record sha256 ${hex}` });
  stamp(f);
};

test('H3: a record that is not JSON, not valid, or for another ticket or run holds even with a matching sha256', async () => {
  const f = await reviewed();
  try {
    attach(f, 'land'); stamp(f);
    const good = JSON.parse(fs.readFileSync(rowOf(f).path, 'utf8')) as Record<string, unknown>;
    forge(f, 'not json at all');
    assert.match(holdOf(f) ?? '', /^independent review: the record is missing or unreadable; /);
    for (const bad of [{ version: 2 }, { verdict: 'maybe' }, { tree: 'abc' }, { taskId: 't_other' }, { runId: 'r_other' }]) {
      forge(f, `${JSON.stringify({ ...good, ...bad })}\n`);
      assert.match(holdOf(f) ?? '', /^independent review: the record is not valid; /, JSON.stringify(bad));
    }
    forge(f, `${JSON.stringify(good)}\n`);
    assert.equal(holdOf(f), null, 'the same record, forged the same way, clears it');
    f.store.db.prepare('UPDATE artifacts SET summary = ? WHERE id = ?').run('independent review: land', rowOf(f).id);
    assert.match(holdOf(f) ?? '', /^independent review: the record was changed after it was attached; /, 'a row without a sha256');
  } finally { await f.done(); }
});

test('H3: a record that is a link holds, and is not followed', async () => {
  const f = await reviewed();
  try {
    attach(f, 'land');
    const file = rowOf(f).path;
    const copy = `${file}.copy`;
    fs.copyFileSync(file, copy);
    fs.rmSync(file); fs.symlinkSync(copy, file);
    assert.match(holdOf(f) ?? '', /^independent review: the record is missing or unreadable; /);
  } finally { await f.done(); }
});

test('a ticket that does not land (no repo, or no merge on approve) is not held and nothing is read; no run is H4', async () => {
  const f = await reviewed();
  try {
    const throwing = { get db(): never { throw new Error('read'); } } as unknown as Store;
    assert.equal(independentReviewCheck(throwing, { ...f.task(), repo: null }, f.run(), { acceptTree: null }), null);
    assert.equal(independentReviewCheck(throwing, { ...f.task(), mergeOnApprove: false }, f.run(), { acceptTree: null }), null);
    assert.match(independentReviewCheck(throwing, f.task(), null, { acceptTree: f.tree }) ?? '', /^independent review: required and none attached; /);
  } finally { await f.done(); }
});

test('H4: required with no verdict attached holds', async () => {
  const f = await reviewed();
  try {
    await assertHeld(f, new RegExp(`^independent review: required and none attached; foreman attach-review ${f.id} --verdict land --tree ${f.tree}$`));
  } finally { await f.done(); }
});

test('a land verdict for the reviewed tree lands; the newest verdict wins either way', async () => {
  const f = await reviewed();
  try {
    attach(f, 'land'); stamp(f);
    attach(f, 'fix'); stamp(f);
    await assertHeld(f, /says fix/);
    attach(f, 'land'); stamp(f);
    const out = await applyApproval(f.store, f.id, { source: 'human' });
    assert.equal(out.merge.merged, true, out.merge.reason);
    assert.notEqual(git(f.dir, 'rev-parse', 'HEAD'), f.head);
  } finally { await f.done(); }
});

/** The wall clock stepped back between two attaches: the newer row carries the earlier created_at. */
const stepBack = (f: F): void => {
  const [older, newer] = f.store.db.prepare("SELECT id FROM artifacts WHERE task_id = ? AND type = 'independent-review' ORDER BY rowid").all(f.id);
  const set = f.store.db.prepare('UPDATE artifacts SET created_at = ? WHERE id = ?');
  set.run(2000, older!['id'] as string);
  set.run(1000, newer!['id'] as string);
};

test('a clock step back does not let an older land verdict lift a newer fix', async () => {
  const f = await reviewed();
  try {
    attach(f, 'land'); attach(f, 'fix'); stepBack(f);
    await assertHeld(f, /^independent review: the independent review says fix; /);
  } finally { await f.done(); }
});

test('a clock step back does not let an older fix verdict hold against a newer land', async () => {
  const f = await reviewed();
  try {
    attach(f, 'fix'); attach(f, 'land'); stepBack(f);
    assert.equal(holdOf(f), null);
    const out = await applyApproval(f.store, f.id, { source: 'human' });
    assert.equal(out.merge.merged, true, out.merge.reason);
  } finally { await f.done(); }
});

test('an error reading the rows holds the landing and does not throw', async () => {
  const f = await reviewed();
  try {
    attach(f, 'land');
    const broken = { db: { prepare: () => { throw new Error('database is locked'); } } } as unknown as Store;
    assert.match(independentReviewCheck(broken, f.task(), f.run(), { acceptTree: null }) ?? '', /^independent review: the record is missing or unreadable; /);
  } finally { await f.done(); }
});

test('recordIndependentReview returns the run id and path of the row it added', async () => {
  const f = await reviewed();
  try {
    const out = recordIndependentReview(f.store, f.id, { verdict: 'land', tree: f.tree });
    assert.deepEqual(out, { runId: rowOf(f).runId, path: rowOf(f).path });
  } finally { await f.done(); }
});

test('--as-is: a verdict for the reviewed tree holds a different accepted tree; one for that tree lands', async () => {
  const f = await reviewed();
  try {
    fs.writeFileSync(path.join(f.run().worktreePath!, 'late.txt'), 'by hand\n');
    attach(f, 'land');
    const refused = await applyApproval(f.store, f.id, { source: 'human' });
    const now = /--as-is ([0-9a-f]{40})$/.exec(refused.merge.reason)?.[1] ?? '';
    assert.match(now, /^[0-9a-f]{40}$/, refused.merge.reason);
    await assertHeld(f, new RegExp(`^independent review: it reviewed tree ${f.tree}, not ${now}; `), now);
    attach(f, 'land', now); stamp(f);
    const out = await applyApproval(f.store, f.id, { source: 'human', acceptTree: now });
    assert.equal(out.merge.merged, true, out.merge.reason);
  } finally { await f.done(); }
});

test('an owner-gate approval is held too, and a tree its caller names is not the one the verdict must match', async () => {
  const f = await reviewed();
  try {
    for (const verdict of ['none', 'other tree']) {
      if (verdict === 'other tree') attach(f, 'land', WRONG);
      const out = await applyApproval(f.store, f.id, { source: 'owner-gate', acceptTree: WRONG });
      assert.equal(out.merge.merged, false, out.merge.reason);
      assert.match(out.merge.reason, /^independent review: /, verdict);
      assert.equal(f.task().status, 'awaiting-approval');
      assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.head, 'main is unchanged');
    }
  } finally { await f.done(); }
});

test('a ticket closed off the gate (nothing lands) is not held', async () => {
  const f = await reviewed();
  try {
    f.store.setStatus(f.id, 'awaiting-human', 'on the desk');
    const out = await applyApproval(f.store, f.id, { source: 'human' });
    assert.doesNotMatch(out.merge.reason, /independent review/);
    assert.equal(f.task().status, 'done');
    assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.head, 'nothing landed');
  } finally { await f.done(); }
});

test('off: a fix verdict does not hold, no event mentions it, and the check reads nothing', async () => {
  const f = await reviewed();
  try {
    attach(f, 'fix');
    for (const off of ['off', '']) {
      process.env['FOREMAN_INDEPENDENT_REVIEW'] = off;
      assert.equal(holdOf(f), null);
    }
    delete process.env['FOREMAN_INDEPENDENT_REVIEW'];
    const out = await applyApproval(f.store, f.id, { source: 'human' });
    assert.equal(out.merge.merged, true, out.merge.reason);
    assert.equal(f.store.eventsForTask(f.id).some((e) => /independent review/.test(e.message.replace(/^independent-review: .*/, ''))), false);
    const throwing = { get db(): never { throw new Error('read'); } } as unknown as Store;
    assert.equal(independentReviewCheck(throwing, f.task(), f.run(), { acceptTree: null }), null);
  } finally { await f.done(); }
});

test('an unrecognised mode value holds and names the value', async () => {
  const f = await reviewed();
  try {
    attach(f, 'land');
    process.env['FOREMAN_INDEPENDENT_REVIEW'] = 'requird';
    assert.match(holdOf(f) ?? '', /^independent review: FOREMAN_INDEPENDENT_REVIEW is 'requird', not 'off' or 'required'; /);
    await assertHeld(f, /'requird'/);
  } finally { await f.done(); }
});

test('a verdict attached to an earlier run is not read: a new run holds with H4', async () => {
  const f = await reviewed();
  try {
    attach(f, 'land');
    assert.equal(holdOf(f), null);
    const second = f.store.startRun(f.id);
    f.store.setTestsPassed(second.id, true);
    f.store.endRun(second.id, 'succeeded', { exitCode: 0, summary: 'ok' });
    f.store.addVerdict({ runId: second.id, taskId: f.id, verdict: 'pass', disagreement: false, council: [] });
    f.store.setRunMeta(second.id, { reviewedTree: f.tree });
    assert.match(reviewHolds(f.store, f.id).independentReview ?? '', /^independent review: required and none attached; /);
  } finally { await f.done(); }
});

test('through ownerGate a held ticket is held as hard-human and the owner is never called', async () => {
  const f = await reviewed();
  const dir = scratchDir('foreman-indep-claude-');
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, `#!/bin/sh\ntouch "${dir}/called"\nexit 1\n`);
  fs.chmodSync(bin, 0o755);
  process.env['FOREMAN_CLAUDE_BIN'] = bin;
  try {
    const decision = await ownerGate({ task: f.task(), run: f.run(), store: f.store });
    assert.equal(decision, 'hold');
    assert.ok(
      f.store.eventsForTask(f.id).some((e) => /hard-human: independent review: required and none attached/.test(e.message)),
      f.store.eventsForTask(f.id).map((e) => e.message).join('\n'),
    );
    assert.equal(fs.existsSync(path.join(dir, 'called')), false, 'the owner call was never made');
  } finally {
    delete process.env['FOREMAN_CLAUDE_BIN'];
    await f.done();
  }
});

test('recordIndependentReview refuses bad input and writes nothing', async () => {
  const f = await reviewed();
  try {
    assert.throws(() => attach(f, 'maybe'), /verdict/);
    assert.throws(() => attach(f, 'land', 'abc'), /tree/);
    assert.throws(() => recordIndependentReview(f.store, 't_nope', { verdict: 'land', tree: f.tree }), /no run/);
    assert.equal(f.store.artifactsForTask(f.id).some((a) => a.type === 'independent-review'), false);
    attach(f, 'land'); attach(f, 'land');
    const rows = f.store.artifactsForTask(f.id).filter((a) => a.type === 'independent-review');
    assert.equal(new Set(rows.map((r) => r.path)).size, 2, 'a second record never overwrites the first');
  } finally { await f.done(); }
});

test('recordIndependentReview leaves another call\'s tmp file alone and lands as the next number', async () => {
  const f = await reviewed();
  try {
    const runId = f.store.latestRun(f.id)!.id;
    const tmp = path.join(config.artifactRoot, `${runId}.independent-review.1.json.tmp`);
    fs.mkdirSync(config.artifactRoot, { recursive: true });
    fs.writeFileSync(tmp, 'another call is mid-write');
    attach(f, 'land');
    assert.equal(fs.existsSync(path.join(config.artifactRoot, `${runId}.independent-review.2.json`)), true, 'landed as .2.json');
    assert.equal(fs.readFileSync(tmp, 'utf8'), 'another call is mid-write', 'the other call\'s tmp file is still there');
  } finally { await f.done(); }
});

test('recordIndependentReview removes its own tmp file: on success and after the number is taken', async () => {
  const f = await reviewed();
  try {
    const at = (n: number, ext = ''): string => path.join(config.artifactRoot, `${f.run().id}.independent-review.${n}.json${ext}`);
    fs.mkdirSync(config.artifactRoot, { recursive: true });
    fs.writeFileSync(at(1), 'taken');
    attach(f, 'land');
    assert.equal(fs.readFileSync(at(1), 'utf8'), 'taken', 'the taken number is never overwritten');
    assert.equal(fs.existsSync(at(2)), true, 'landed as .2.json');
    assert.equal(fs.existsSync(at(1, '.tmp')), false, 'its tmp for the taken number is removed');
    assert.equal(fs.existsSync(at(2, '.tmp')), false, 'its tmp for the landed number is removed');
  } finally { await f.done(); }
});

test('recordIndependentReview removes its own tmp file when the write fails part way', async (t) => {
  const f = await reviewed();
  try {
    const tmp = path.join(config.artifactRoot, `${f.run().id}.independent-review.1.json.tmp`);
    const real = fs.writeFileSync;
    const m = t.mock.method(fs, 'writeFileSync', (...a: Parameters<typeof fs.writeFileSync>) => {
      real(...a); // the file now exists with bytes in it, as after a short write
      throw Object.assign(new Error('EFBIG: file too large, write'), { code: 'EFBIG' });
    });
    try { assert.throws(() => attach(f, 'land'), /EFBIG/); } finally { m.mock.restore(); }
    assert.equal(fs.existsSync(tmp), false, 'the partial tmp file is removed');
    assert.equal(f.store.artifactsForTask(f.id).some((a) => a.type === 'independent-review'), false, 'no record row');
  } finally { await f.done(); }
});
