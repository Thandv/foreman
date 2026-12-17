// Live check of the tool isolation: runs the real `claude` CLI once per lane with the exact argv Foreman builds
// and asserts what the CLI says it offers in its init event. It spends a little money on a signed-in CLI, so it is
// NOT part of `npm run verify` (that runs test/*.test.ts and scripts/checks/*.ts only). Run it by hand:
//
//   npm run live:tool-isolation
//
// Exit 0: every lane matched. Exit 1: a mismatch or a CLI failure. Exit 0 with "SKIP": no `claude` binary.
// FOREMAN_CLAUDE_BIN names the binary, as for the daemon.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeCodeSpec, workerToolSet } from '../src/runners/cliRunners.ts';
import { claudeWorkerEnv } from '../src/runners/claudeIsolation.ts';
import { ownerCliArgs } from '../src/assistant/ownerCall.ts';
import { clearPlaybookCache } from '../src/playbooks.ts';
import { probeTask } from '../src/types.ts';

const bin = process.env['FOREMAN_CLAUDE_BIN'] ?? 'claude';
const PROMPT = 'Reply with the single word ok. Do not use any tool.';

const probe = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 30_000 });
if (probe.error || probe.status !== 0) {
  console.log(`SKIP: no runnable '${bin}' binary`);
  process.exit(0);
}

process.env['FOREMAN_PLAYBOOKS_DIR'] ??= path.resolve('playbooks');
clearPlaybookCache();

// The owner argv is the one ownerCall sends (ownerCliArgs), with only the output format swapped to stream-json
// (plus --verbose, which it needs) so the init event can be read. The owner env is process.env: ownerCall passes none.
function ownerProbeArgv(): string[] {
  const argv = ownerCliArgs(PROMPT, 'haiku');
  const i = argv.indexOf('--output-format');
  argv[i + 1] = 'stream-json';
  return [...argv, '--verbose'];
}

type Lane = { name: string; argv: string[]; tools: string[]; env: NodeJS.ProcessEnv };
const workerEnv = claudeWorkerEnv({ id: 'live-tool-isolation' });
const worker = (extra: Partial<Parameters<typeof probeTask>[0]>) => {
  const task = probeTask({ role: 'dev', sensitivity: 'S1', ...extra });
  return { argv: claudeCodeSpec.buildArgs(PROMPT, [], task), tools: workerToolSet(task) };
};
const lanes: Lane[] = [
  { name: 'owner', argv: ownerProbeArgv(), tools: [], env: process.env },
  { name: 'worker (no web)', ...worker({ playbook: 'software' }), env: workerEnv },
  { name: 'worker (web)', ...worker({ role: 'assistant', playbook: 'research' }), env: workerEnv },
];

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'foreman-live-tools-'));
let failed = false;
for (const lane of lanes) {
  const res = spawnSync(bin, lane.argv, { cwd, env: lane.env, encoding: 'utf8', timeout: 180_000, maxBuffer: 64e6 });
  const init = res.stdout
    .split('\n')
    .map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return null; } })
    .find((e) => e && e['type'] === 'system' && e['subtype'] === 'init');
  if (!init) {
    console.log(`FAIL ${lane.name}: no init event (exit ${res.status}) ${res.stderr.slice(0, 300)}`);
    failed = true;
    continue;
  }
  if (!Array.isArray(init['tools']) || !Array.isArray(init['mcp_servers'])) {
    console.log(`FAIL ${lane.name}: the init event has no tools or mcp_servers array`);
    failed = true;
    continue;
  }
  const got = init['tools'].map(String).sort();
  const want = [...lane.tools].sort();
  const mcp = init['mcp_servers'];
  const ok = JSON.stringify(got) === JSON.stringify(want) && mcp.length === 0;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${lane.name}: tools [${got.join(',')}] expected [${want.join(',')}]; mcp servers ${mcp.length}`);
  if (!ok) failed = true;
}
fs.rmSync(cwd, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
