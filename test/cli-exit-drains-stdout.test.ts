import { testHome, scratchDir } from './env.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from '../src/config.ts';
import { Store } from '../src/queue.ts';

const CLI = path.join(config.sourceRoot, 'src', 'cli.ts');

/** An epic with enough tickets that the debrief document is well over 64 KiB. */
function seed(home: string): string {
  const store = new Store(path.join(home, 'foreman.db'));
  try {
    const mk = (title: string, parentId: string | null) => store.addTask({
      title, prompt: `Do: ${title}`, kind: 'code', runner: 'claude-code', playbook: 'soft', role: 'dev', gate: 'human',
      parentId, mergeOnApprove: true, maxRepairs: 6, acceptance: '1. it works\n2. a test proves it',
    });
    const epic = mk('Big epic', null);
    for (let i = 0; i < 120; i++) mk(`ticket number ${i} with a title that takes some room in the document`, epic.id);
    return epic.id;
  } finally {
    store.close();
  }
}

function run(home: string, argv: string[], readBytes: number | null): Promise<{ out: Buffer; err: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, FOREMAN_HOME: home, FOREMAN_DB: path.join(home, 'foreman.db'), FOREMAN_PREWARM: 'off' };
    const child = spawn(process.execPath, [CLI, ...argv], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let got = 0;
    let err = '';
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.stdout.on('data', (d: Buffer) => {
      chunks.push(d);
      got += d.length;
      // An early-closed reader (`| head -c N`): stop reading and close our end.
      if (readBytes !== null && got >= readBytes) child.stdout.destroy();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ out: Buffer.concat(chunks), err, code }));
  });
}

test('cli: `debrief --json` through a pipe delivers the whole document when it is over 64 KiB', async () => {
  const home = scratchDir('foreman-exit-drain-');
  try {
    const id = seed(home);
    const { out, err, code } = await run(home, ['debrief', id, '--json', '--no-model'], null);
    assert.equal(code, 0, err);
    assert.ok(out.length > 65536, `document is ${out.length} bytes`);
    assert.ok(JSON.parse(out.toString('utf8')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('cli: a reader that closes the pipe early still gets the command\'s own exit code and no uncaught exception', async () => {
  const home = scratchDir('foreman-exit-epipe-');
  try {
    const id = seed(home);
    const { code, err } = await run(home, ['debrief', id, '--json', '--no-model'], 100);
    assert.equal(code, 0, err);
    assert.doesNotMatch(err, /EPIPE|Uncaught|node:internal|at .*\(.*:\d+:\d+\)/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

void testHome;
