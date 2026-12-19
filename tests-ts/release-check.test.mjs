import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';

const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const script = resolve('scripts/release-check.mjs');
function repo(files) {
  const d = mkdtempSync(join(tmpdir(), 'mock-release-')); dirs.push(d);
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(d, name, '..'), { recursive: true }); writeFileSync(join(d, name), text); }
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: d, stdio: 'pipe' });
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'x');
  return { d, git };
}
const check = d => spawnSync(process.execPath, [script], { cwd: d, encoding: 'utf8' });
const good = { 'package.json': JSON.stringify({ version: '1.2.3' }), LICENSE: 'MIT License\n', 'docs/release-notes/1.2.3.md': '# notes\n' };

test('a clean tree with matching notes and an MIT license passes and reports the commit', () => {
  const { d, git } = repo(good), result = check(d);
  assert.equal(result.status, 0); assert.match(result.stdout, /Release check passed for 1\.2\.3 at commit [0-9a-f]{40} \(nothing was published\)/);
  assert.ok(result.stdout.includes(git('rev-parse', 'HEAD').toString().trim()));
});

test('missing notes, a bad version, a non-MIT license or uncommitted changes fail with reasons', () => {
  for (const [files, pattern] of [[{ ...good, 'docs/release-notes/1.2.3.md': undefined }, /1\.2\.3\.md is missing/], [{ ...good, 'package.json': JSON.stringify({ version: '1.2' }) }, /not semver/], [{ ...good, LICENSE: 'Proprietary\n' }, /not MIT/]]) {
    const clean = Object.fromEntries(Object.entries(files).filter(([, v]) => v !== undefined));
    const result = check(repo(clean).d); assert.equal(result.status, 1); assert.match(result.stderr, pattern);
  }
  const { d } = repo(good); writeFileSync(join(d, 'LICENSE'), 'MIT License\nchanged\n');
  const dirty = check(d); assert.equal(dirty.status, 1); assert.match(dirty.stderr, /uncommitted changes/);
});

test('the repository carries a release version, notes and an honest limits runbook', () => {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(version, '0.1.0');
  assert.match(readFileSync(`docs/release-notes/${version}.md`, 'utf8'), /not.*been tagged, published or deployed/s);
  const runbook = readFileSync('docs/runbook.md', 'utf8');
  for (const text of ['no live end-to-end worker poll/post run', 'unverified', 'separate explicit authorization', 'overBudget', 'Real GitHub/CurseForge reader implementations']) assert.ok(runbook.includes(text), text);
});
