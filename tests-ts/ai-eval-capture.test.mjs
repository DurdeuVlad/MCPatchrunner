import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

const servers = [], dirs = [];
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const KEY = 'sk-eval-capture-secret-DO-NOT-LEAK-12345';
const prices = { 'luna-test': { inputPerMTok: 1, outputPerMTok: 1 }, 'terra-test': { inputPerMTok: 1, outputPerMTok: 1 }, 'single-test': { inputPerMTok: 1, outputPerMTok: 1 } };
const lunaAnswer = JSON.stringify({ version: 1, changes: [{ text: 'Startup improved.', evidence: ['notes'] }], warnings: [], unknowns: [] });
const terraAnswer = JSON.stringify({ version: 1, headline: 'Startup improved', summary: 'A concise supported release.', bullets: [{ text: 'Startup is faster.', evidence: ['notes'] }], warnings: [] });
function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
}
async function openAiStub(options = {}) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      requests.push({ url: request.url, method: request.method, headers: request.headers, body });
      let text = 'Single-model announcement: Startup improved.';
      if (body.model === 'luna-test') text = options.invalidLuna ? 'this is not json' : lunaAnswer;
      else if (body.model === 'terra-test') text = options.invalidTerra ? 'not json either' : terraAnswer;
      send(response, 200, { output: [{ type: 'message', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 100, output_tokens: 1024, total_tokens: 1124 } });
    });
  });
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'ai-eval-capture-test-')); dirs.push(dir); return dir;
}
function caseFile(dir, notes = 'Startup improved.\n\nWarning: backup before upgrading.') {
  const item = { id: 'case1', label: 'Case One', category: 'sparse', source: { kind: 'github-release', repository: 'owner/repo', releaseId: '1', url: 'https://github.com/owner/repo/releases/tag/v1' }, release: { displayName: 'Repo', tag: 'v1', publishedAt: '2026-01-01T00:00:00Z', notes, links: ['https://github.com/owner/repo/releases/tag/v1'] }, supporting: [{ id: 'commit:abc1234', text: 'Improve startup' }], compatibility: 'Minecraft 1.21.1, Fabric' };
  const file = join(dir, 'cases.json');
  writeFileSync(file, JSON.stringify({ version: 1, cases: [item] }, null, 2));
  return { file, item };
}
function childEnv(base, extra = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/(TOKEN|KEY|SECRET|PASSWORD)/i.test(name)) delete env[name];
  Object.assign(env, {
    OPENAI_API_KEY: KEY, OPENAI_API_BASE: base, AI_BUDGET_USD: '1', AI_PRICES_JSON: JSON.stringify(prices),
    LUNA_MODEL: 'luna-test', TERRA_MODEL: 'terra-test', SINGLE_MODEL: 'single-test'
  }, extra);
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete env[name];
  return env;
}
function runCapture(args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['scripts/ai-eval-capture.mjs', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));

test('dry-run prints the planned calls and worst-case estimate while making zero requests', async () => {
  const dir = tempDir(), cases = caseFile(dir), api = await openAiStub(), out = join(dir, 'out');
  const run = await runCapture(['--cases', cases.file, '--dry-run', '--out', out], childEnv(api.baseUrl));
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /zero provider requests/);
  assert.match(run.stdout, /"plannedCalls": 4/);
  assert.match(run.stdout, /"worstCaseUsd": /);
  assert.doesNotMatch(run.stdout, /"worstCaseUsd": 0,/);
  assert.equal(api.requests.length, 0);
  assert.equal(existsSync(out), false);
});

test('key, budget, price and repeat guards refuse before capture', async () => {
  const dir = tempDir(), cases = caseFile(dir), api = await openAiStub();
  for (const [extra, pattern] of [
    [{ OPENAI_API_KEY: undefined }, /OPENAI_API_KEY is required/],
    [{ AI_BUDGET_USD: '0' }, /AI_BUDGET_USD must be positive/],
    [{ AI_PRICES_JSON: '{}' }, /AI_PRICES_JSON must price/]
  ]) {
    const run = await runCapture(['--cases', cases.file, '--out', join(dir, 'x')], childEnv(api.baseUrl, extra));
    assert.equal(run.status, 2);
    assert.match(run.stderr, pattern);
  }
  const repeats = await runCapture(['--cases', cases.file, '--repeats', '4'], childEnv(api.baseUrl));
  assert.equal(repeats.status, 2);
  assert.match(repeats.stderr, /--repeats/);
  assert.equal(api.requests.length, 0);
});

test('the explicit unpriced escape hatch captures with null cost', async () => {
  const dir = tempDir(), cases = caseFile(dir), api = await openAiStub(), out = join(dir, 'out');
  const env = childEnv(api.baseUrl, { AI_PRICES_JSON: '{}', AI_ALLOW_UNPRICED: '1' });
  const run = await runCapture(['--cases', cases.file, '--modes', 'single', '--out', out], env);
  assert.equal(run.status, 0, `${run.stdout}
${run.stderr}`);
  assert.equal(api.requests.length, 1);
  const artifact = readJson(join(out, 'case1-single-1.json'));
  assert.equal(artifact.costUsd, null);
  assert.equal(readJson(join(out, 'index.json')).files[0].costUsd, null);
});

test('each mode writes required capture fields, exact prompts, metadata and no secrets or scoring verdicts', async () => {
  const dir = tempDir(), cases = caseFile(dir), api = await openAiStub(), out = join(dir, 'out');
  const run = await runCapture(['--cases', cases.file, '--out', out], childEnv(api.baseUrl));
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.equal(api.requests.length, 3);
  assert.deepEqual(api.requests.map(row => row.body.model), ['single-test', 'luna-test', 'terra-test']);
  assert.ok(api.requests.every(row => row.headers.authorization === `Bearer ${KEY}`));
  assert.ok(api.requests.every(row => row.body.store === false && row.body.max_output_tokens > 0));
  const single = readJson(join(out, 'case1-single-1.json'));
  assert.equal(single.case.id, 'case1');
  assert.match(single.case.sha256, /^[0-9a-f]{64}$/);
  assert.equal(single.model, 'single-test');
  assert.match(single.instructions, /directly from untrusted release evidence/);
  assert.equal(single.prompt, single.calls[0].input);
  assert.match(single.prompt, /Minecraft 1\.21\.1, Fabric/);
  assert.equal(single.rawResponseText, 'Single-model announcement: Startup improved.');
  assert.equal(single.content, 'Single-model announcement: Startup improved.');
  assert.equal(single.inputTokens, 100);
  assert.equal(single.outputTokens, 1024);
  assert.ok(Math.abs(single.costUsd - 0.001124) < 0.000000001);
  assert.equal(single.fallback.occurred, false);
  assert.match(single.commitSha, /^[0-9a-f]{40}$/);
  assert.match(single.nodeVersion, /^v24/);
  assert.equal(typeof single.evidencePack.sha256, 'string');
  const two = readJson(join(out, 'case1-two-stage-1.json'));
  assert.equal(two.model.luna, 'luna-test');
  assert.equal(two.model.terra, 'terra-test');
  assert.equal(two.calls.length, 2);
  assert.ok(two.calls.every(call => call.instructions && call.input));
  assert.equal(two.calls[0].rawResponseText, lunaAnswer);
  assert.equal(two.calls[1].rawResponseText, terraAnswer);
  assert.equal(two.fallback.occurred, false);
  assert.match(two.content, /Startup is faster/);
  const basic = readJson(join(out, 'case1-basic-1.json'));
  assert.match(basic.content, /Full release: https:\/\/github\.com\/owner\/repo\/releases\/tag\/v1/);
  const index = readFileSync(join(out, 'index.json'), 'utf8'), readme = readFileSync(join(out, 'README.md'), 'utf8');
  assert.match(index, /"unscored": true/);
  assert.match(readme, /Human assessment still required/);
  assert.doesNotMatch(index + readme, /\bpass\b|quality score/i);
  for (const file of ['case1-basic-1.json', 'case1-single-1.json', 'case1-two-stage-1.json', 'index.json', 'README.md']) assert.ok(!readFileSync(join(out, file), 'utf8').includes(KEY));
});

test('the hash lock rejects a mutated immutable case', async () => {
  const dir = tempDir(), cases = caseFile(dir), api = await openAiStub(), out = join(dir, 'out');
  const first = await runCapture(['--cases', cases.file, '--modes', 'basic', '--out', out], childEnv(api.baseUrl));
  assert.equal(first.status, 0, first.stderr);
  const mutated = readJson(cases.file);
  mutated.cases[0].release.notes = 'Mutated after capture.';
  writeFileSync(cases.file, JSON.stringify(mutated));
  const second = await runCapture(['--cases', cases.file, '--modes', 'basic', '--out', join(dir, 'out2')], childEnv(api.baseUrl));
  assert.equal(second.status, 2);
  assert.match(second.stderr, /changed after snapshot lock|does not match its stored sha256/);
});

test('--max-usd stops further provider calls while recording fallback artifacts', async () => {
  const dir = tempDir(), cases = caseFile(dir), api = await openAiStub(), out = join(dir, 'out');
  const run = await runCapture(['--cases', cases.file, '--modes', 'single', '--repeats', '2', '--max-usd', '0.003', '--out', out], childEnv(api.baseUrl));
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.equal(api.requests.length, 1);
  const first = readJson(join(out, 'case1-single-1.json')), second = readJson(join(out, 'case1-single-2.json'));
  assert.equal(first.fallback.occurred, false);
  assert.equal(second.fallback.occurred, true);
  assert.match(second.validationError, /budget/);
});

test('two-stage fallback records the invalid Luna response and reason without a Terra call', async () => {
  const dir = tempDir(), cases = caseFile(dir), api = await openAiStub({ invalidLuna: true }), out = join(dir, 'out');
  const run = await runCapture(['--cases', cases.file, '--modes', 'two-stage', '--out', out], childEnv(api.baseUrl));
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.equal(api.requests.length, 1);
  const artifact = readJson(join(out, 'case1-two-stage-1.json'));
  assert.equal(artifact.fallback.occurred, true);
  assert.match(artifact.fallback.reason, /invalid-json/);
  assert.equal(artifact.rawResponseText, 'this is not json');
  assert.equal(artifact.calls.length, 1);
  assert.equal(artifact.calls[0].role, 'luna');
  assert.equal(artifact.content, artifact.basicContent);
});

test('Terra invalid answers are retried once and fallback records attempts without hiding the raw outputs', async () => {
  const dir = tempDir(), cases = caseFile(dir), api = await openAiStub({ invalidTerra: true }), out = join(dir, 'out');
  const run = await runCapture(['--cases', cases.file, '--modes', 'two-stage', '--out', out], childEnv(api.baseUrl));
  assert.equal(run.status, 0, `${run.stdout}
${run.stderr}`);
  assert.equal(api.requests.length, 3);
  const artifact = readJson(join(out, 'case1-two-stage-1.json'));
  assert.equal(artifact.fallback.occurred, true);
  assert.equal(artifact.attempts.terra, 2);
  assert.equal(artifact.retries.terra, 1);
  assert.deepEqual(artifact.calls.map(call => call.role), ['luna', 'terra', 'terra']);
  assert.deepEqual(artifact.rawResponseText.slice(1), ['not json either', 'not json either']);
  assert.match(artifact.validationError, /invalid twice/);
});

test('empty notes remain valid sparse-case input', async () => {
  const dir = tempDir(), cases = caseFile(dir, ''), api = await openAiStub(), out = join(dir, 'out');
  const run = await runCapture(['--cases', cases.file, '--modes', 'basic', '--out', out], childEnv(api.baseUrl));
  assert.equal(run.status, 0, run.stderr);
  assert.match(readJson(join(out, 'case1-basic-1.json')).content, /No release notes were provided/);
});

test('snapshot reads releases through the GitHub provider and never overwrites existing cases', async () => {
  const dir = tempDir(), casesPath = join(dir, 'cases.json');
  const existing = { id: 'existing', label: 'Existing', category: 'other', source: { kind: 'inline' }, release: { displayName: 'Existing', tag: 'v0', publishedAt: '2025-01-01T00:00:00Z', notes: 'Keep me.', links: ['https://example.test/release'] } };
  writeFileSync(casesPath, JSON.stringify({ version: 1, cases: [existing] }));
  const releases = [2, 1].map(id => ({ id, draft: false, prerelease: false, published_at: `2026-01-0${id}T00:00:00Z`, tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: `Notes ${id}`, name: `Release ${id}` }));
  const server = createServer((request, response) => {
    if (request.url === '/repos/owner/repo') return send(response, 200, { id: 123, full_name: 'owner/repo', private: false });
    if (request.url === '/repos/owner/repo/releases?per_page=100') return send(response, 200, releases);
    send(response, 404, {});
  });
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, GITHUB_API_BASE: `http://127.0.0.1:${server.address().port}` };
  delete env.GITHUB_TOKEN;
  const first = await runCapture(['snapshot', 'owner/repo', '--count', '2', '--cases', casesPath], env);
  assert.equal(first.status, 0, first.stderr);
  const data = readJson(casesPath);
  assert.equal(data.cases.length, 3);
  assert.equal(data.cases[0].id, 'existing');
  assert.equal(data.cases[0].release.notes, 'Keep me.');
  assert.deepEqual(data.cases.slice(1).map(item => item.release.tag), ['v2', 'v1']);
  assert.ok(data.cases.slice(1).every(item => item.category === 'other' && /^[0-9a-f]{64}$/.test(item.sha256)));
  const lock = readJson(join(dir, 'ai-eval-cases.lock.json'));
  assert.equal(Object.keys(lock).length, 3);
  const second = await runCapture(['snapshot', 'owner/repo', '--count', '2', '--cases', casesPath], env);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /added 0 cases/);
  assert.equal(readJson(casesPath).cases.length, 3);
});
