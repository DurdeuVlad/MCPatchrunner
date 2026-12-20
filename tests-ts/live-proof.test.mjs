import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

const servers = [], dirs = [];
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const TOKEN = 'discord-live-proof-secret-token-12345', CF_KEY = 'curseforge-live-proof-secret-key-12345';
const CHANNEL = '123456789012345678', ALERT = '223456789012345678', NOACCESS = '323456789012345678', REPO = 'owner/harness-test';
function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}
function cfFile(project, id) {
  return { id, gameId: 432, modId: Number(project), isAvailable: true, displayName: `Version ${id}`, fileName: `project-${id}.jar`, releaseType: 1, fileStatus: 4, fileDate: '2026-12-01T10:00:00Z', downloadUrl: `https://edge.forgecdn.net/files/${project}/${id}/project-${id}.jar`, gameVersions: ['1.21.1', 'fabric'] };
}
async function serviceStub(state, options = {}) {
  const requests = [], messages = new Map();
  let nextMessage = 0, cfRequests = 0;
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8'), body = text ? JSON.parse(text) : undefined;
      requests.push({ method: request.method, url: request.url, body, headers: request.headers });
      const ghState = JSON.parse(readFileSync(state, 'utf8'));
      if (request.url === `/repos/${REPO}`) return send(response, 200, { id: 123, full_name: REPO, private: false });
      if (request.url === `/repos/${REPO}/releases?per_page=100`) return send(response, 200, ghState.releases);
      const mod = /^\/v1\/mods\/(\d+)$/.exec(request.url ?? '');
      if (mod) return send(response, 200, { data: { id: Number(mod[1]), gameId: 432, links: { websiteUrl: `https://www.curseforge.com/minecraft/mc-mods/project-${mod[1]}` } } });
      const files = /^\/v1\/mods\/(\d+)\/files\?index=0&pageSize=50$/.exec(request.url ?? '');
      if (files) {
        cfRequests++;
        const data = [cfFile(files[1], Number(files[1].slice(-2)) + 10)];
        if (options.cfNewAtRequest && files[1] === '1687734' && cfRequests > options.cfNewAtRequest) data.push(cfFile('1687734', 99));
        return send(response, 200, { data, pagination: { index: 0, pageSize: 50, resultCount: data.length, totalCount: data.length } });
      }
      const changelog = /^\/v1\/mods\/(\d+)\/files\/(\d+)\/changelog$/.exec(request.url ?? '');
      if (changelog) return send(response, 200, { data: `<p>Notes ${changelog[2]}</p>` });
      const post = /^\/channels\/(\d+)\/messages$/.exec(request.url ?? '');
      if (post && request.method === 'POST') {
        const id = String(300000000000000000n + BigInt(nextMessage++));
        const message = { id, channel_id: post[1], content: body.content, mention_everyone: false };
        messages.set(id, message);
        return send(response, 200, { id });
      }
      const messagePath = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(request.url ?? '');
      if (messagePath && request.method === 'GET') {
        const message = messages.get(messagePath[2]);
        if (!message) return send(response, 404, { message: 'missing' });
        return send(response, 200, { ...message, content: options.leakSecret ? `${message.content}\n${TOKEN}` : message.content });
      }
      if (messagePath && request.method === 'PATCH') {
        const message = messages.get(messagePath[2]);
        if (!message) return send(response, 404, { message: 'missing' });
        message.content = body.content;
        return send(response, 200, { id: messagePath[2] });
      }
      send(response, 404, { message: 'not found' });
    });
  });
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, messages, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
function makeWorld(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'live-proof-test-')); dirs.push(dir);
  const state = join(dir, 'github-state.json'), shim = join(dir, 'gh-shim.mjs');
  writeFileSync(state, JSON.stringify({ nextId: 1, releases: [{ id: 1, draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z', tag_name: 'v1', html_url: `https://github.com/${REPO}/releases/tag/v1`, body: 'baseline', name: 'v1' }] }));
  writeFileSync(shim, `import { readFileSync, writeFileSync } from 'node:fs';\nconst file = process.env.LIVE_PROOF_GH_STATE, args = process.argv.slice(2);\nconst read = () => JSON.parse(readFileSync(file, 'utf8')), write = value => writeFileSync(file, JSON.stringify(value));\nif (args[0] === 'auth' && args[1] === 'status') process.exit(0);\nif (args[0] === 'release' && args[1] === 'create') {\n  const state = read(), tag = args[2], title = args[args.indexOf('--title') + 1], notes = args[args.indexOf('--notes') + 1], id = ++state.nextId;\n  state.releases.unshift({ id, draft: false, prerelease: false, published_at: new Date().toISOString(), tag_name: tag, html_url: 'https://github.com/${REPO}/releases/tag/' + tag, body: notes, name: title });\n  write(state); console.log('created'); process.exit(0);\n}\nif (args[0] === 'release' && args[1] === 'delete') {\n  const state = read(), tag = args[2]; state.releases = state.releases.filter(row => row.tag_name !== tag); write(state); process.exit(0);\n}\nconsole.error('unexpected gh args ' + args.join(' ')); process.exit(1);\n`);
  return { dir, state, shim };
}
function harnessEnv(stub, world, extra = {}) {
  return {
    DISCORD_BOT_TOKEN: TOKEN, DISCORD_TEST_CHANNEL_ID: CHANNEL, DISCORD_ALERT_CHANNEL_ID: ALERT,
    GITHUB_TEST_REPO: REPO, CURSEFORGE_API_KEY: CF_KEY, LIVE_PROOF_STUB_BASE: stub.baseUrl,
    LIVE_PROOF_GH: world.shim, LIVE_PROOF_GH_STATE: world.state, ...extra
  };
}
function runHarness(env, args = ['--dry-run-stub']) {
  const childEnv = { ...process.env, ...env };
  for (const name of ['DASHBOARD_DB', 'GITHUB_API_BASE', 'CURSEFORGE_API_BASE', 'DISCORD_API_BASE', 'OPENAI_API_BASE', 'DISCORD_ALLOW_ANY_CHANNEL']) if (!Object.hasOwn(env, name)) delete childEnv[name];
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['scripts/live-proof.mjs', ...args], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}
function reportPath(run) {
  const match = /^Live proof evidence report: (.+)$/m.exec(run.stdout);
  assert.ok(match, `missing report path\nstdout:${run.stdout}\nstderr:${run.stderr}`);
  return match[1].trim();
}
function statuses(report) {
  return Object.fromEntries([...report.matchAll(/\| (C\d+) [^|]+ \| (pass|fail|not-tested|blocked) \|/g)].map(row => [row[1], row[2]]));
}

test('guard failures exit 2 before writing a report', async () => {
  const world = makeWorld(), base = { LIVE_PROOF_STUB_BASE: 'http://127.0.0.1:1', LIVE_PROOF_GH: world.shim, LIVE_PROOF_GH_STATE: world.state, DISCORD_TEST_CHANNEL_ID: CHANNEL, DISCORD_ALERT_CHANNEL_ID: ALERT, GITHUB_TEST_REPO: REPO, DISCORD_BOT_TOKEN: TOKEN };
  for (const override of [
    { DISCORD_BOT_TOKEN: undefined },
    { GITHUB_TEST_REPO: 'owner/production' },
    { DISCORD_ALERT_CHANNEL_ID: CHANNEL },
    { DISCORD_ALLOW_ANY_CHANNEL: '1' },
    { DASHBOARD_DB: join(world.dir, 'production.db') }
  ]) {
    const env = { ...base, ...override };
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
    const run = await runHarness(env);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /refused to run/);
    assert.doesNotMatch(run.stdout, /Live proof evidence report:/);
  }
  const withoutShim = { ...base };
  delete withoutShim.LIVE_PROOF_GH;
  const noShim = await runHarness(withoutShim);
  assert.equal(noShim.status, 2);
  assert.match(noShim.stderr, /requires LIVE_PROOF_GH/);
  const badGh = join(world.dir, 'bad-gh.mjs');
  writeFileSync(badGh, 'process.exit(1)');
  const unauthenticated = await runHarness({ ...base, LIVE_PROOF_GH: badGh });
  assert.equal(unauthenticated.status, 2);
  assert.match(unauthenticated.stderr, /gh auth status failed/);
  assert.doesNotMatch(unauthenticated.stdout, /Live proof evidence report:/);
});

test('a fully stubbed run passes testable checks, writes a temp report, cleans releases, and stays honestly incomplete', async () => {
  const world = makeWorld(), stub = await serviceStub(world.state);
  const run = await runHarness(harnessEnv(stub, world, { DISCORD_NOACCESS_CHANNEL_ID: NOACCESS }));
  assert.equal(run.status, 0, `stdout:${run.stdout}\nstderr:${run.stderr}`);
  const file = reportPath(run), report = readFileSync(file, 'utf8');
  assert.ok(file.includes(tmpdir()), file);
  assert.ok(!file.startsWith(join('docs', 'research')));
  assert.deepEqual(statuses(report), { C1: 'pass', C2: 'pass', C3: 'pass', C4: 'pass', C5: 'pass', C6: 'pass', C7: 'not-tested', C8: 'not-tested', C9: 'pass', C10: 'pass', C11: 'pass' });
  assert.match(report, /RESULT: INCOMPLETE/);
  assert.match(report, /C8 paired CurseForge\/GitHub edit: not-tested/);
  assert.ok(!report.includes(TOKEN));
  assert.ok(!report.includes(CF_KEY));
  assert.equal(stub.messages.size, 2);
  const ghState = JSON.parse(readFileSync(world.state, 'utf8'));
  assert.deepEqual(ghState.releases.map(row => row.tag_name), ['v1']);
});

test('missing CurseForge key marks CurseForge checks not-tested and never silently skips them', async () => {
  const world = makeWorld(), stub = await serviceStub(world.state), env = harnessEnv(stub, world);
  delete env.CURSEFORGE_API_KEY;
  const run = await runHarness(env);
  assert.equal(run.status, 0, run.stderr);
  const report = readFileSync(reportPath(run), 'utf8'), found = statuses(report);
  assert.equal(found.C6, 'not-tested');
  assert.equal(found.C7, 'not-tested');
  assert.match(report, /CURSEFORGE_API_KEY is absent; CurseForge checks were not run/);
  assert.match(report, /RESULT: INCOMPLETE/);
});

test('a leaked secret in captured live text fails redaction but is never written to the report', async () => {
  const world = makeWorld(), stub = await serviceStub(world.state, { leakSecret: true });
  const run = await runHarness(harnessEnv(stub, world));
  assert.equal(run.status, 1, run.stderr);
  const file = reportPath(run), report = readFileSync(file, 'utf8'), found = statuses(report);
  assert.equal(found.C10, 'fail');
  assert.match(report, /secret values appeared in captured artifacts/);
  assert.ok(!report.includes(TOKEN));
  assert.ok(!readFileSync(file, 'utf8').includes(CF_KEY));
});

test('CF_PROOF_WAIT=1 polls a genuinely new stub file and records its public-file evidence', async () => {
  const world = makeWorld(), stub = await serviceStub(world.state, { cfNewAtRequest: 9 });
  const run = await runHarness(harnessEnv(stub, world, { CF_PROOF_WAIT: '1' }));
  assert.equal(run.status, 0, `stdout:${run.stdout}\nstderr:${run.stderr}`);
  const report = readFileSync(reportPath(run), 'utf8'), found = statuses(report);
  assert.equal(found.C7, 'pass');
  assert.match(report, /file=99/);
  assert.match(report, /transitions=.*fileStatus/);
  assert.equal(stub.messages.size, 3);
});
