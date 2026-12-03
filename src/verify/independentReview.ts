import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import type { Store } from '../queue.ts';
import type { Run, Task } from '../types.ts';

const VERDICTS = ['land', 'fix', 'reject'];
const TREE = /^[0-9a-f]{40,64}$/;

/**
 * Attach a person's independent review of the latest run: `<run>.independent-review.<n>.json` (never overwritten)
 * and an `independent-review` artifact row whose summary carries the file's sha256. Throws, writing nothing, on bad input.
 */
export function recordIndependentReview(store: Store, taskId: string, r: { verdict: string; tree: string }): { runId: string; path: string } {
  const run = store.latestRun(taskId);
  if (!run) throw new Error(`task ${taskId} has no run to review`);
  if (!VERDICTS.includes(r.verdict)) throw new Error(`verdict must be land, fix or reject, not '${r.verdict}'`);
  if (!TREE.test(r.tree)) throw new Error('tree must be a 40 to 64 digit lowercase hex git tree id');
  const rec = { version: 1, taskId, runId: run.id, verdict: r.verdict, tree: r.tree, at: new Date().toISOString() };
  const body = `${JSON.stringify(rec, null, 2)}\n`;
  fs.mkdirSync(config.artifactRoot, { recursive: true });
  for (let n = 1; ; n++) {
    const file = path.join(config.artifactRoot, `${run.id}.independent-review.${n}.json`);
    const tmp = `${file}.tmp`;
    let wrote = false; // this call created tmp, so it removes it, even after a failed write
    try {
      const fd = fs.openSync(tmp, 'wx');
      wrote = true;
      try { fs.writeFileSync(fd, body); } finally { fs.closeSync(fd); }
      fs.linkSync(tmp, file); // fails if the file exists: never overwrites
    } catch (e) {
      if (wrote) fs.rmSync(tmp, { force: true }); // a tmp this call did not create belongs to another call

      if ((e as NodeJS.ErrnoException).code === 'EEXIST' && n < 10_000) continue;
      throw e;
    }
    fs.rmSync(tmp, { force: true });
    const hex = createHash('sha256').update(body).digest('hex');
    store.addArtifact({ runId: run.id, taskId, type: 'independent-review', path: file, summary: `independent review: ${r.verdict} for tree ${r.tree}; record sha256 ${hex}` });
    return { runId: run.id, path: file };
  }
}

/** Why an independent review holds this landing, or null. Mode is read at each check. Never throws. */
export function independentReviewCheck(store: Store, task: Task, run: Run | null, opts: { acceptTree?: string | null } = {}): string | null {
  const mode = process.env['FOREMAN_INDEPENDENT_REVIEW'] ?? '';
  if (mode === '' || mode === 'off') return null;
  if (!task.repo || !task.mergeOnApprove) return null;
  const match = opts.acceptTree ?? run?.reviewedTree ?? null;
  const ask = (why: string): string => `independent review: ${why}; foreman attach-review ${task.id} --verdict land --tree ${match ?? '<tree>'}`;
  if (mode !== 'required') return ask(`FOREMAN_INDEPENDENT_REVIEW is '${mode}', not 'off' or 'required'`);
  if (!run) return ask('required and none attached');
  try {
    // Newest by insertion order: created_at is wall clock, and a clock that steps back must not revive an older verdict.
    const row = store.db
      .prepare("SELECT path, summary FROM artifacts WHERE task_id = ? AND run_id = ? AND type = 'independent-review' ORDER BY rowid DESC LIMIT 1")
      .get(task.id, run.id) as { path: string; summary: string | null } | undefined;
    if (!row) return ask('required and none attached');
    const m = /record sha256 ([0-9a-f]{64})$/.exec(row.summary ?? '');
    if (!match) return ask('there is no reviewed tree to compare against');
    // A regular file of record size only: a FIFO would block the daemon loop, a huge file bloat it, a link point elsewhere.
    const st = fs.lstatSync(row.path);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return ask('the record is missing or unreadable');
    const bytes = fs.readFileSync(row.path);
    if (!m || createHash('sha256').update(bytes).digest('hex') !== m[1]) return ask('the record was changed after it was attached');
    const v = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    if (v['version'] !== 1 || !VERDICTS.includes(String(v['verdict'])) || typeof v['tree'] !== 'string' || !TREE.test(v['tree'])
      || v['taskId'] !== task.id || v['runId'] !== run.id) return ask('the record is not valid');
    if (v['verdict'] !== 'land') return ask(`the independent review says ${String(v['verdict'])}`);
    if (v['tree'] !== match) return ask(`it reviewed tree ${v['tree']}, not ${match}`);
    return null;
  } catch {
    return ask('the record is missing or unreadable');
  }
}
