import './env.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The text of every inline code span and every relative link target in a markdown file. */
function spansAndLinks(md: string): { code: string[]; links: string[] } {
  const code = [...md.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);
  const links = [...md.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!).filter((l) => !/^[a-z]+:/i.test(l));
  return { code, links };
}

/** Repo paths STATUS.md names that do not exist: a link target, or a code span that is one path (a `/` or a file extension). */
function missingPaths(md: string, dir: string): string[] {
  const { code, links } = spansAndLinks(md);
  const named = [
    ...links.map((l) => l.split('#')[0]!),
    ...code.filter((c) => !/[\s*<>{}@]/.test(c) && (c.includes('/') || /\.(md|ts|sh|json)$/.test(c))),
  ].filter(Boolean);
  return [...new Set(named)].filter((p) => !fs.existsSync(path.join(dir, p)));
}

/** `npm run <script>` (and `npm test`) names in code spans that package.json does not define. */
function missingScripts(md: string, scripts: Record<string, string>): string[] {
  const names: string[] = [];
  for (const c of spansAndLinks(md).code) {
    for (const m of c.matchAll(/\bnpm run ([\w:.-]+)/g)) names.push(m[1]!);
    if (/\bnpm (test|t)\b/.test(c)) names.push('test');
  }
  return [...new Set(names)].filter((n) => !(n in scripts));
}

/** `foreman <cmd>` names in code spans that the help text does not list. */
function missingCommands(md: string, help: string): string[] {
  const known = new Set<string>(['help']);
  for (const m of help.matchAll(/^ {2}foreman ([a-z][a-z-]*)/gm)) known.add(m[1]!);
  const names: string[] = [];
  for (const c of spansAndLinks(md).code) for (const m of c.matchAll(/(?<![\w/-])foreman ([a-z][a-z-]*)/g)) names.push(m[1]!);
  return [...new Set(names)].filter((n) => !known.has(n));
}

/** `FOREMAN_*` names in code spans (any `=value` stripped) that no source text contains. */
function missingEnvVars(md: string, source: string): string[] {
  const names: string[] = [];
  for (const c of spansAndLinks(md).code) for (const m of c.matchAll(/\bFOREMAN_[A-Z0-9_]+/g)) names.push(m[0]);
  return [...new Set(names)].filter((n) => !new RegExp(`(?<![A-Za-z0-9_])${n}(?![A-Za-z0-9_])`).test(source));
}

/** The text of every file under src/, joined. */
function srcText(): string {
  const parts: string[] = [];
  for (const f of fs.readdirSync(path.join(root, 'src'), { recursive: true, withFileTypes: true })) {
    if (f.isFile()) parts.push(fs.readFileSync(path.join(f.parentPath, f.name), 'utf8'));
  }
  return parts.join('\n');
}

const status = fs.readFileSync(path.join(root, 'STATUS.md'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
const helpText = (): string => execFileSync(process.execPath, [path.join(root, 'src', 'cli.ts'), 'help'], { encoding: 'utf8' });

test('STATUS.md names only files and paths that exist', () => {
  assert.deepEqual(missingPaths(status, root), []);
});

test('STATUS.md names only npm scripts that package.json defines', () => {
  assert.ok(/npm run verify\b/.test(status), 'STATUS.md names the gate');
  assert.deepEqual(missingScripts(status, pkg.scripts), []);
});

test('STATUS.md names only foreman commands that the CLI usage lists', () => {
  assert.deepEqual(missingCommands(status, helpText()), []);
});

test('STATUS.md names only FOREMAN_ environment variables that src/ uses', () => {
  assert.ok(/`FOREMAN_[A-Z_]+/.test(status), 'STATUS.md cites at least one variable');
  assert.deepEqual(missingEnvVars(status, srcText()), []);
});

test('README links STATUS.md and STATUS.md has its sections', () => {
  assert.match(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), /\]\(STATUS\.md\)/);
  for (const h of ['What works', 'The gate', 'Known flakes', 'Known limitations', 'What is unpushed']) {
    assert.match(status, new RegExp(`^## ${h}$`, 'm'), h);
  }
  assert.match(status, /\]\(docs\/limitations\.md\)/);
  assert.match(status, /git log --oneline @\{u\}\.\./);
});

test('STATUS.md states the sandbox modes, the default, the token requirement and the follow-ups', () => {
  for (const mode of ['`off`', '`tests` (the default)', '`all`']) assert.ok(status.includes(mode), mode);
  assert.match(status, /unconfined by default/);
  assert.match(status, /claude setup-token/);
  assert.match(status, /FOREMAN_SANDBOX=all/);
  for (const h of ['Last landed', 'Worker sandbox: the main open risk', 'Open limitations and follow-ups']) {
    assert.match(status, new RegExp(`^## ${h}$`, 'm'), h);
  }
  assert.doesNotMatch(status, /\/Users\/|\/home\/|\bPR #?\d+|\bt_[0-9a-f]{10}\b/, 'no private paths or daily-changing ids');
});

test('the STATUS.md checks report a missing path, script and command', () => {
  const md = 'See `docs/nope.md`, [x](gone/file.ts), `npm run zebra`, `foreman zebra <id>`.';
  assert.deepEqual(missingPaths(md, root), ['gone/file.ts', 'docs/nope.md']);
  assert.deepEqual(missingScripts(md, pkg.scripts), ['zebra']);
  assert.deepEqual(missingCommands(md, '  foreman serve\n'), ['zebra']);
  const env = md + ' Set `FOREMAN_ZEBRA_MODE=all` or `FOREMAN_SANDBOX`.';
  assert.deepEqual(missingEnvVars(env, 'x FOREMAN_SANDBOX y'), ['FOREMAN_ZEBRA_MODE']);
  // a renamed variable must not match by prefix: the old name is missing when only the longer one exists
  assert.deepEqual(missingEnvVars('Set `FOREMAN_SANDBOX`.', 'x FOREMAN_SANDBOX_MODE y'), ['FOREMAN_SANDBOX']);
  assert.deepEqual(missingEnvVars('Set `FOREMAN_SANDBOX`.', 'x FOREMAN_SANDBOX_MODE FOREMAN_SANDBOX;'), []);
  assert.deepEqual(missingEnvVars('Set `FOREMAN_SANDBOX`.', 'XFOREMAN_SANDBOX'), ['FOREMAN_SANDBOX']);
  // a name with a digit is read whole, not cut at the digit
  assert.deepEqual(missingEnvVars('Set `FOREMAN_V2`.', 'x FOREMAN_V2 y'), []);
});
