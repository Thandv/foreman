/**
 * FOREMAN_SANDBOX=all: the claude-code worker under profile-worker.sb, signed in with the owner-made token
 * (sandbox.ts readWorkerToken). Anything missing — the sandbox, the token, the slot socket — is a thrown error and no
 * process: in this mode a worker never starts unsandboxed. The token goes into this one child's environment and
 * nowhere else; its argv, the probe, the preflight and every slot command run without it.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CLOUD_AUTH } from './claudeIsolation.ts';
import { readWorkerToken, sandboxAvailable, SandboxError, wrapChecked, worktreeGitDir } from '../security/sandbox.ts';
import { startSlotServer, type SlotRun } from '../verify/slotServer.ts';
import { SLOT_SOCK_ENV } from '../verify/testSlot.ts';
import { privateHome, removeScratch } from '../verify/tests.ts';

const TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';
/** Other ways the CLI signs in: the daemon's own, not a sandboxed worker's. */
const OTHER_SIGN_INS = [TOKEN_ENV, 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS'];
/** …and the provider switches (Bedrock, Vertex, Foundry, their endpoints) with the cloud credentials that go with them. */
const PROVIDER_ENV = /^(CLAUDE_CODE_USE_|ANTHROPIC_(BEDROCK|VERTEX|FOUNDRY)_)/;
const dropped = (name: string): boolean =>
  OTHER_SIGN_INS.includes(name) || PROVIDER_ENV.test(name) || CLOUD_AUTH.some((c) => c.names.includes(name) || c.prefixes.some((p) => name.startsWith(p)));

async function requireSandbox(): Promise<void> {
  const answer = await sandboxAvailable();
  // Not 'nested' either: whatever sandbox this process is in is not the worker's.
  if (answer !== 'ok') throw new SandboxError(`FOREMAN_SANDBOX=all and no worker can be sandboxed here (${answer}); the worker was not started`);
}

function workerBaseEnv(env: NodeJS.ProcessEnv, home: ReturnType<typeof privateHome>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, ...home.env, CLAUDE_CODE_TMPDIR: fs.realpathSync(home.tmp) };
  for (const name of Object.keys(out)) if (dropped(name)) delete out[name];
  return out;
}

export interface SandboxedWorker {
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** The same line with the token cut out of it: worker output goes to logs, traces and the database. */
  redact: (line: string) => string;
  close: () => Promise<void>;
}

/** How to spawn `bin args…` as the sandboxed worker of `run`. Throws, having started nothing, when it cannot be. */
export async function sandboxedWorker(bin: string, args: string[], env: NodeJS.ProcessEnv, run: SlotRun): Promise<SandboxedWorker> {
  await requireSandbox();
  const token = await readWorkerToken();
  const home = privateHome();
  let slots: Awaited<ReturnType<typeof startSlotServer>> | null = null;
  const close = async (): Promise<void> => {
    await slots?.close();
    for (const d of home.dirs) removeScratch(d);
  };
  try {
    slots = await startSlotServer(run);
    const launch = await wrapChecked(
      'worker',
      { jail: run.jail, tmp: home.tmp, home: home.dir, realGit: await worktreeGitDir(run.jail), claudeCfg: env['CLAUDE_CONFIG_DIR'], slotSock: slots.sock },
      bin,
      args,
    );
    return {
      ...launch,
      env: { ...workerBaseEnv(env, home), [SLOT_SOCK_ENV]: slots.sock, [TOKEN_ENV]: token },
      redact: (line) => line.replaceAll(token, '[worker token]'),
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

/** The preflight in this mode: the sandbox, a usable token file, and `bin --version` run in a scratch jail without the token. */
export async function sandboxedPreflight(bin: string, env: NodeJS.ProcessEnv): Promise<void> {
  await requireSandbox();
  await readWorkerToken();
  const home = privateHome();
  const jail = fs.mkdtempSync(path.join(os.tmpdir(), 'foreman-sbx-'));
  try {
    const launch = await wrapChecked('worker', { jail, tmp: home.tmp, home: home.dir, claudeCfg: env['CLAUDE_CONFIG_DIR'] }, bin, ['--version']);
    await promisify(execFile)(launch.cmd, launch.args, { cwd: jail, timeout: 20_000, env: workerBaseEnv(env, home) });
  } finally {
    for (const d of [...home.dirs, jail]) removeScratch(d);
  }
}
