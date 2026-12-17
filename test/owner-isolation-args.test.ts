import { scratchDir } from './env.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chat, resolveSpec } from '../src/models.ts';
import { ownerCall, ownerCliArgs } from '../src/assistant/ownerCall.ts';
import { ownerIsolationArgs } from '../src/runners/claudeIsolation.ts';

/** A stand-in `claude` that writes one argv element per line to `argv.txt` and answers with a valid envelope. */
function recordingCli(): { bin: string; argvFile: string } {
  const dir = scratchDir('foreman-owner-isolation-');
  const bin = path.join(dir, 'claude');
  const argvFile = path.join(dir, 'argv.txt');
  fs.writeFileSync(bin, [
    '#!/bin/sh',
    `for a in "$@"; do printf '%s\\n' "$a" >> '${argvFile}'; done`,
    'printf \'{"result":"ok","usage":{"input_tokens":1,"output_tokens":1}}\'',
    '',
  ].join('\n'), { mode: 0o755 });
  return { bin, argvFile };
}

const argvOf = (file: string): string[] => fs.readFileSync(file, 'utf8').split('\n').slice(0, -1);

/** The element after `flag`, so an empty-string value is told apart from a missing flag. */
function valueAfter(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i < 0 ? undefined : argv[i + 1];
}

function assertIsolated(argv: string[]): void {
  assert.equal(valueAfter(argv, '--tools'), '', '--tools is followed by an empty element');
  assert.ok(argv.includes('--strict-mcp-config'));
  assert.equal(valueAfter(argv, '--mcp-config'), '{"mcpServers":{}}');
  assert.equal(valueAfter(argv, '--setting-sources'), '', '--setting-sources is followed by an empty element');
  assert.ok(!argv.includes('--bare'), 'no --bare: OAuth must keep working');
  assert.ok(!argv.includes('--disallowed-tools'), 'an empty tool set leaves nothing to disallow');
}

async function withBin<T>(bin: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env['FOREMAN_CLAUDE_BIN'];
  process.env['FOREMAN_CLAUDE_BIN'] = bin;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env['FOREMAN_CLAUDE_BIN'];
    else process.env['FOREMAN_CLAUDE_BIN'] = prev;
  }
}

test('ownerIsolationArgs offers no tools, no MCP servers and no settings sources', () => {
  assert.deepEqual(ownerIsolationArgs(), ['--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '']);
});

test('ownerCall starts the CLI with the isolation args and keeps its model and turn flags', async () => {
  const { bin, argvFile } = recordingCli();
  const r = await withBin(bin, () => ownerCall('judge this', { model: 'claude-opus-5-5', maxTurns: 2, cwd: path.dirname(bin) }));
  assert.equal(r.text, 'ok');
  const argv = argvOf(argvFile);
  assertIsolated(argv);
  assert.equal(valueAfter(argv, '-p'), 'judge this');
  assert.equal(valueAfter(argv, '--model'), 'claude-opus-5-5');
  assert.equal(valueAfter(argv, '--max-turns'), '2');
  assert.equal(valueAfter(argv, '--output-format'), 'json');
});

test('ownerCliArgs is the argv ownerCall sends', async () => {
  const { bin, argvFile } = recordingCli();
  await withBin(bin, () => ownerCall('judge this', { model: 'claude-opus-5-5', maxTurns: 2, cwd: path.dirname(bin) }));
  assert.deepEqual(ownerCliArgs('judge this', 'claude-opus-5-5', 2), argvOf(argvFile));
});

test('the chat path through the claude CLI starts it with the isolation args and keeps --max-turns 3', async () => {
  const { bin, argvFile } = recordingCli();
  const r = await withBin(bin, () => chat({ alias: 'haiku', sensitivity: 'S1', messages: [{ role: 'user', content: 'hello' }] }));
  assert.equal(r.text, 'ok');
  const argv = argvOf(argvFile);
  assertIsolated(argv);
  assert.equal(valueAfter(argv, '--model'), resolveSpec('haiku').model);
  assert.equal(valueAfter(argv, '--output-format'), 'json');
  assert.equal(valueAfter(argv, '--max-turns'), '3');
});
