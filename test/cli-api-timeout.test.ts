import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';

const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.ts');

/** Run the CLI against a daemon that takes the request and never answers. */
async function runAgainstSilentDaemon(
  argv: string[],
  env: Record<string, string>,
  answerAfterMs?: number,
): Promise<{ output: string; code: number | null; ms: number }> {
  const timers: NodeJS.Timeout[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    // With answerAfterMs the daemon is slow, not silent: it answers once that long has passed.
    if (answerAfterMs !== undefined) {
      timers.push(setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'), answerAfterMs));
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    const started = Date.now();
    const child = spawn(process.execPath, [CLI, ...argv], {
      env: { ...process.env, FOREMAN_PORT: String(port), FOREMAN_HOST: '127.0.0.1', FOREMAN_RUN_ID: '', ...env },
    });
    let output = '';
    child.stderr.on('data', (c) => (output += c));
    child.stdout.on('data', (c) => (output += c));
    const code = await new Promise<number | null>((r) => child.on('close', r));
    return { output, code, ms: Date.now() - started };
  } finally {
    for (const t of timers) clearTimeout(t);
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test('a fractional FOREMAN_API_TIMEOUT_S such as 1.1 still ends in the timeout message, not a reach error', async () => {
  const r = await runAgainstSilentDaemon(['ls'], { FOREMAN_API_TIMEOUT_S: '1.1' });
  assert.notEqual(r.code, 0);
  assert.match(r.output, /daemon did not answer within 1\.1 s/);
});

test('doctor keeps waiting past the default bound for a slow daemon', async () => {
  // The default bound is 1 s here; the daemon answers after 2.5 s. Doctor passes its own longer wait.
  const r = await runAgainstSilentDaemon(['doctor'], { FOREMAN_API_TIMEOUT_S: '1' }, 2_500);
  assert.doesNotMatch(r.output, /did not answer/);
  assert.ok(r.ms >= 2_500, `ended after ${r.ms} ms, before the daemon answered`);
});

test('a command to a daemon that never answers fails with "daemon did not answer within N s" inside the bound', async () => {
  const r = await runAgainstSilentDaemon(['ls'], { FOREMAN_API_TIMEOUT_S: '1' });
  assert.notEqual(r.code, 0);
  assert.match(r.output, /daemon did not answer within 1 s/);
  assert.ok(r.ms < 15_000, `took ${r.ms} ms`);
});

test('a daemon that sends headers then stalls the body fails with the timeout message, not an empty answer', async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('[');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    const child = spawn(process.execPath, [CLI, 'ls'], {
      env: { ...process.env, FOREMAN_PORT: String(port), FOREMAN_HOST: '127.0.0.1', FOREMAN_RUN_ID: '', FOREMAN_API_TIMEOUT_S: '1' },
    });
    let output = '';
    child.stderr.on('data', (c) => (output += c));
    child.stdout.on('data', (c) => (output += c));
    const code = await new Promise<number | null>((r) => child.on('close', r));
    assert.notEqual(code, 0);
    assert.match(output, /daemon did not answer within 1 s/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
