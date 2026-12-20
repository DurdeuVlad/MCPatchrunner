#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { backup, restore } from '../dist/backup.js';
import { scanFiles } from '../dist/curseforge.js';
import { discordSinkFromEnv, loadOrCreateSinkId } from '../dist/live/discord-rest.js';
import { createLiveProviders } from '../dist/worker-cli.js';
import { addSource } from '../dist/sources.js';
import { runCycle } from '../dist/worker.js';

const execFileAsync = promisify(execFile);
const dryRunStub = process.argv.slice(2).includes('--dry-run-stub');
const unknownArgs = process.argv.slice(2).filter(arg => arg !== '--dry-run-stub');
const env = process.env;
const secretEntries = Object.entries(env)
  .filter(([name, value]) => /(TOKEN|KEY|SECRET|PASSWORD)/i.test(name) && typeof value === 'string' && value.length > 0)
  .sort((a, b) => b[1].length - a[1].length);
const scrub = value => {
  let text = String(value);
  for (const [, secret] of secretEntries) text = text.split(secret).join('[redacted]');
  return text;
};
const rawArtifacts = [], httpEvidence = [], commandEvidence = [], checks = [], createdTags = [];
const iso = () => new Date().toISOString();
const evidenceText = error => scrub(error instanceof Error ? error.message : String(error));
function remember(value) { rawArtifacts.push(String(value)); }
function guardExit(problems) {
  console.error(`Live proof refused to run:\n- ${problems.map(scrub).join('\n- ')}`);
  process.exit(2);
}
function invocation(args) {
  const command = env.LIVE_PROOF_GH || 'gh';
  return /\.[cm]?js$/i.test(command) ? { file: process.execPath, args: [command, ...args] } : { file: command, args };
}
async function gh(args) {
  const lf = String.fromCharCode(10), cr = String.fromCharCode(13), escapedNewline = String.fromCharCode(92, 110);
  const call = invocation(args), shown = args.map(arg => arg.split(cr).join('').split(lf).join(escapedNewline)).join(' ');
  try {
    const result = await execFileAsync(call.file, call.args, { encoding: 'utf8', timeout: 30000, windowsHide: true });
    remember(`gh ${args.join(' ')} stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    commandEvidence.push(scrub(`gh ${shown} -> exit 0`));
    return { ok: true, stdout: scrub(result.stdout), stderr: scrub(result.stderr) };
  } catch (error) {
    remember(`gh ${args.join(' ')} failure:\n${error?.stdout ?? ''}\n${error?.stderr ?? ''}\n${error?.message ?? error}`);
    commandEvidence.push(scrub(`gh ${shown} -> failed`));
    return { ok: false, error: scrub(`${error?.stderr || error?.message || 'gh command failed'}`) };
  }
}
function staticGuardProblems() {
  const problems = [];
  if (unknownArgs.length) problems.push(`unknown argument: ${unknownArgs[0]}`);
  for (const name of ['DISCORD_BOT_TOKEN', 'DISCORD_TEST_CHANNEL_ID', 'DISCORD_ALERT_CHANNEL_ID', 'GITHUB_TEST_REPO']) if (!env[name]) problems.push(`${name} is required`);
  const repo = env.GITHUB_TEST_REPO ?? '';
  if (repo) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) problems.push('GITHUB_TEST_REPO must be owner/name');
    else if (!/test/i.test(repo.split('/')[1]) && env.LIVE_PROOF_CONFIRM_REPO !== repo) problems.push('GITHUB_TEST_REPO repository name must contain "test" or exactly equal LIVE_PROOF_CONFIRM_REPO');
  }
  for (const name of ['DISCORD_TEST_CHANNEL_ID', 'DISCORD_ALERT_CHANNEL_ID', 'DISCORD_NOACCESS_CHANNEL_ID']) {
    if (env[name] && !/^[1-9][0-9]{0,19}$/.test(env[name])) problems.push(`${name} must be a Discord snowflake`);
  }
  if (env.DISCORD_TEST_CHANNEL_ID && env.DISCORD_TEST_CHANNEL_ID === env.DISCORD_ALERT_CHANNEL_ID) problems.push('DISCORD_TEST_CHANNEL_ID and DISCORD_ALERT_CHANNEL_ID must be different channels');
  if (env.DISCORD_NOACCESS_CHANNEL_ID && [env.DISCORD_TEST_CHANNEL_ID, env.DISCORD_ALERT_CHANNEL_ID].includes(env.DISCORD_NOACCESS_CHANNEL_ID)) problems.push('DISCORD_NOACCESS_CHANNEL_ID must differ from the two allowed evidence channels');
  if (env.DISCORD_ALLOW_ANY_CHANNEL === '1') problems.push('DISCORD_ALLOW_ANY_CHANNEL=1 is forbidden');
  if (env.DASHBOARD_DB) problems.push('DASHBOARD_DB must be unset; the harness always creates a fresh temporary database');
  if (dryRunStub && !env.LIVE_PROOF_STUB_BASE) problems.push('--dry-run-stub requires LIVE_PROOF_STUB_BASE');
  if (dryRunStub && !env.LIVE_PROOF_GH) problems.push('--dry-run-stub requires LIVE_PROOF_GH so the real gh CLI is never invoked');
  if (dryRunStub && env.LIVE_PROOF_STUB_BASE) {
    try {
      const stub = new URL(env.LIVE_PROOF_STUB_BASE);
      if (stub.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(stub.hostname) || stub.username || stub.password || stub.search || stub.hash) problems.push('LIVE_PROOF_STUB_BASE must be a local http URL without credentials or query');
    } catch { problems.push('LIVE_PROOF_STUB_BASE must be a valid local http URL'); }
  }
  if (!dryRunStub) for (const name of ['GITHUB_API_BASE', 'CURSEFORGE_API_BASE', 'DISCORD_API_BASE', 'OPENAI_API_BASE', 'LIVE_PROOF_STUB_BASE', 'LIVE_PROOF_GH', 'LIVE_PROOF_GH_STATE']) if (env[name]) problems.push(`${name} is a test-only override and must be unset for live proof`);
  return problems;
}
async function validateGuards() {
  const problems = staticGuardProblems();
  if (problems.length) guardExit(problems);
  const auth = await gh(['auth', 'status']);
  if (!auth.ok) guardExit([`gh auth status failed; authenticate gh for release creation only in ${env.GITHUB_TEST_REPO}: ${auth.error}`]);
}

await validateGuards();

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const method = init.method ?? (input instanceof Request ? input.method : 'GET');
  const url = input instanceof Request ? input.url : String(input);
  try {
    const response = await realFetch(input, init);
    httpEvidence.push(scrub(`${method} ${url} -> ${response.status}`));
    return response;
  } catch (error) {
    remember(`fetch failure ${method} ${url}: ${error instanceof Error ? error.message : error}`);
    httpEvidence.push(scrub(`${method} ${url} -> network error`));
    throw error;
  }
};

const workDir = mkdtempSync(join(tmpdir(), 'mcpatchrunner-live-proof-'));
const dbPath = join(workDir, 'state.db');
const repo = env.GITHUB_TEST_REPO;
const testChannel = env.DISCORD_TEST_CHANNEL_ID;
const harnessEnv = { ...env, DASHBOARD_DB: dbPath, POLL_INTERVAL_SECONDS: '60' };
if (dryRunStub) {
  harnessEnv.GITHUB_API_BASE = env.LIVE_PROOF_STUB_BASE;
  harnessEnv.CURSEFORGE_API_BASE = env.LIVE_PROOF_STUB_BASE;
  harnessEnv.DISCORD_API_BASE = env.LIVE_PROOF_STUB_BASE;
}
const discordCount = { attempts: 0, posts: [], patchAttempts: 0, patches: [] };
function wrapSink(inner) {
  const sink = async message => {
    discordCount.attempts++;
    remember(`Discord post candidate content:\n${message.content}`);
    const outcome = await inner(message);
    if (outcome.state === 'sent') discordCount.posts.push({ channel: message.channel, messageId: outcome.messageId, content: message.content });
    return outcome;
  };
  sink.outboxId = inner.outboxId;
  if (inner.edit) sink.edit = async (messageId, message) => {
    discordCount.patchAttempts++;
    remember(`Discord edit candidate content:\n${message.content}`);
    const outcome = await inner.edit(messageId, message);
    if (outcome.state === 'sent') discordCount.patches.push({ channel: message.channel, messageId, content: message.content });
    return outcome;
  };
  return sink;
}
function compose() {
  const live = createLiveProviders(dbPath, harnessEnv);
  try {
    const inner = discordSinkFromEnv(harnessEnv, { outboxId: loadOrCreateSinkId(dbPath), baseUrl: harnessEnv.DISCORD_API_BASE });
    return { live, sink: wrapSink(inner) };
  } catch (error) { live.close(); throw error; }
}
async function proofCycle(logs = []) {
  const runtime = compose();
  try {
    return await runCycle(dbPath, {
      providers: runtime.live.providers, sink: runtime.sink, owner: `live-proof-${randomUUID()}`, leaseSeconds: 120,
      maxAttempts: 1, sleep: async () => {}, log: line => { remember(`worker log: ${line}`); logs.push(scrub(line)); }
    });
  } finally { runtime.live.close(); }
}
async function readGithub() {
  const live = createLiveProviders(dbPath, harnessEnv);
  try { return await live.providers.github(repo); } finally { live.close(); }
}
async function readCurseforge(project) {
  const live = createLiveProviders(dbPath, harnessEnv);
  try { return await live.providers.curseforge(project); } finally { live.close(); }
}
async function readCurseforgeForBaseline(project) {
  const live = createLiveProviders(dbPath, harnessEnv, { needChangelog: () => false });
  try { return await live.providers.curseforge(project); } finally { live.close(); }
}
async function baselineGithub() {
  const data = await readGithub();
  addSource(dbPath, { provider: 'github', source: repo, displayName: 'Live proof GitHub', channel: testChannel, filters: { includePrereleases: false } }, () => data);
}
async function baselineCurseforge(project) {
  const data = await readCurseforgeForBaseline(project);
  addSource(dbPath, { provider: 'curseforge', projectId: project, displayName: `CurseForge ${project}`, channel: testChannel, filters: { types: ['release'] } }, () => data);
  return scanFiles(project, data, { types: ['release'] }).size;
}
function tableExists(name) {
  const db = new DatabaseSync(dbPath);
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); } finally { db.close(); }
}
function announcementRows() {
  if (!tableExists('announcements')) return [];
  const db = new DatabaseSync(dbPath);
  try { return db.prepare('SELECT release_id,state,message_id,content,channel FROM announcements WHERE repository=?').all(repo); } finally { db.close(); }
}
function cfAnnouncementRows() {
  if (!tableExists('cf_announcements')) return [];
  const db = new DatabaseSync(dbPath);
  try { return db.prepare('SELECT project_id,file_id,state,message_id,content,channel FROM cf_announcements').all(); } finally { db.close(); }
}
function cfSeenCounts() {
  if (!tableExists('cf_seen_files')) return {};
  const db = new DatabaseSync(dbPath);
  try { return Object.fromEntries(db.prepare('SELECT project_id,COUNT(*) AS count FROM cf_seen_files GROUP BY project_id').all().map(row => [row.project_id, Number(row.count)])); } finally { db.close(); }
}
function jump(channel, messageId) {
  return env.DISCORD_GUILD_ID ? `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${channel}/${messageId}` : `channel ${channel} message ${messageId}`;
}
function discordBase() { return (harnessEnv.DISCORD_API_BASE ?? 'https://discord.com/api/v10').replace(/\/+$/, ''); }
async function getMessage(channel, messageId) {
  const response = await fetch(`${discordBase()}/channels/${channel}/messages/${messageId}`, {
    headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }, redirect: 'error', signal: AbortSignal.timeout(15000)
  });
  const text = await response.text();
  remember(`Discord GET /channels/${channel}/messages/${messageId}: status ${response.status}, body:\n${text}`);
  if (!response.ok) throw new Error(scrub(`Discord message read failed with status ${response.status}`));
  return JSON.parse(text);
}
function updateDestination(channel) {
  const db = new DatabaseSync(dbPath);
  try { db.prepare('UPDATE destinations SET channel=? WHERE repository=?').run(channel, repo); } finally { db.close(); }
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pollDelay = dryRunStub ? 20 : 20000;
async function pollForRelease(marker) {
  const cycles = [];
  for (let attempt = 1; attempt <= 6; attempt++) {
    const result = await proofCycle();
    cycles.push(`cycle ${attempt}: failed=${result.failed.length}, outcomes=${result.outcomes.map(row => `${row.key}:${row.delivery}`).join(',') || 'none'}`);
    const row = announcementRows().find(item => item.state === 'sent' && item.message_id && item.content.includes(marker));
    if (row) return { row, cycles, result };
    if (attempt < 6) await sleep(pollDelay);
  }
  return { row: undefined, cycles, result: undefined };
}
async function createRelease(tag, notes) {
  const created = await gh(['release', 'create', tag, '-R', repo, '--title', `Live proof ${tag}`, '--notes', notes]);
  if (created.ok) createdTags.push(tag);
  return created;
}
async function perform(id, title, run) {
  const started = iso();
  let result;
  try { result = await run(); }
  catch (error) { remember(`unexpected check failure in ${id}: ${error instanceof Error ? error.stack ?? error.message : error}`); result = { status: 'fail', reason: `unexpected harness error: ${evidenceText(error)}`, evidence: [] }; }
  checks.push({ id, title, started, ended: iso(), status: result.status, reason: scrub(result.reason ?? ''), evidence: (result.evidence ?? []).map(scrub) });
}
let c1Passed = false, c2Passed = false, firstPosted;
async function checkC1() {
  await perform('C1', 'GitHub baseline does not replay', async () => {
    await baselineGithub();
    const beforeAttempts = discordCount.attempts;
    const result = await proofCycle();
    const rows = announcementRows();
    const ok = result.failed.length === 0 && rows.length === 0 && discordCount.attempts === beforeAttempts && discordCount.posts.length === 0;
    c1Passed = ok;
    return { status: ok ? 'pass' : 'fail', reason: ok ? 'baseline produced no announcements or Discord posts' : 'baseline replayed, posted, or failed', evidence: [`announcement rows=${rows.length}`, `Discord POST attempts=${discordCount.attempts - beforeAttempts}`, `worker failures=${result.failed.length}`] };
  });
}
async function checkC2() {
  await perform('C2', 'new GitHub releases post exactly once without mentions', async () => {
    if (!c1Passed) return { status: 'blocked', reason: 'C1 did not pass', evidence: [] };
    const stamp = Date.now(), tag1 = `harness-${stamp}`, marker1 = `LIVE-PROOF-MARKER-${stamp}-1`;
    const first = await createRelease(tag1, `Controlled live proof.\n${marker1}`);
    if (!first.ok) return { status: 'fail', reason: `first release creation failed: ${first.error}`, evidence: [] };
    const target1 = discordCount.posts.length + 1, found1 = await pollForRelease(marker1);
    if (!found1.row) return { status: 'fail', reason: 'first release was not posted within six bounded cycles', evidence: found1.cycles };
    const url1 = `https://github.com/${repo}/releases/tag/${tag1}`;
    const message1 = await getMessage(found1.row.channel, found1.row.message_id);
    const firstOk = discordCount.posts.length === target1 && String(message1.content).includes(url1) && String(message1.content).includes(marker1) && message1.mention_everyone === false;
    if (!firstOk) return { status: 'fail', reason: 'first posted message was duplicated, incomplete, or parsed mentions', evidence: [...found1.cycles, `message=${jump(found1.row.channel, found1.row.message_id)}`, `posts=${discordCount.posts.length}`] };
    firstPosted = { channel: found1.row.channel, messageId: found1.row.message_id, url: url1 };
    const tag2 = `${tag1}-mentions`, marker2 = `LIVE-PROOF-MARKER-${stamp}-2`;
    const second = await createRelease(tag2, `Controlled mention proof.\n${marker2}\n@everyone`);
    if (!second.ok) return { status: 'fail', reason: `second release creation failed: ${second.error}`, evidence: [`first message=${jump(firstPosted.channel, firstPosted.messageId)}`] };
    const target2 = target1 + 1, found2 = await pollForRelease(marker2);
    if (!found2.row) return { status: 'fail', reason: 'mention-test release was not posted within six bounded cycles', evidence: found2.cycles };
    const message2 = await getMessage(found2.row.channel, found2.row.message_id);
    const url2 = `https://github.com/${repo}/releases/tag/${tag2}`;
    const ok = discordCount.posts.length === target2 && String(message2.content).includes(url2) && String(message2.content).includes(marker2) && message2.mention_everyone === false;
    c2Passed = ok;
    return { status: ok ? 'pass' : 'fail', reason: ok ? 'two controlled releases produced exactly one message each and mention_everyone stayed false' : 'second message was duplicated, incomplete, or parsed mentions', evidence: [...found1.cycles, ...found2.cycles, `first release=${url1}`, `first=${jump(firstPosted.channel, firstPosted.messageId)}`, `mention release=${url2}`, `mention-test=${jump(found2.row.channel, found2.row.message_id)}`, `mention_everyone=${String(message2.mention_everyone)}`, `successful posts=${discordCount.posts.length}`] };
  });
}
async function checkC3() {
  await perform('C3', 'restart retains state', async () => {
    if (!c2Passed) return { status: 'blocked', reason: 'C2 did not pass', evidence: [] };
    const before = discordCount.posts.length, result = await proofCycle();
    const ok = result.failed.length === 0 && discordCount.posts.length === before;
    return { status: ok ? 'pass' : 'fail', reason: ok ? 'a fresh runtime and cycle posted nothing' : 'a restart duplicated posts or failed', evidence: [`posts before=${before}`, `posts after=${discordCount.posts.length}`, `worker failures=${result.failed.length}`] };
  });
}
async function checkC4() {
  await perform('C4', 'Discord edit path', async () => {
    if (!firstPosted) return { status: 'blocked', reason: 'no harness message is available to edit', evidence: [] };
    const marker = `LIVE-PROOF-EDIT-${Date.now()}`;
    const runtime = compose();
    let outcome;
    try { outcome = await runtime.sink.edit(firstPosted.messageId, { channel: firstPosted.channel, content: `${marker}\nOriginal release: ${firstPosted.url}`, allowedMentions: { parse: [] } }); }
    finally { runtime.live.close(); }
    if (outcome.state !== 'sent') return { status: 'fail', reason: `edit did not succeed: ${outcome.state}`, evidence: [] };
    const message = await getMessage(firstPosted.channel, firstPosted.messageId);
    const ok = String(message.content).includes(marker);
    return { status: ok ? 'pass' : 'fail', reason: ok ? 'PATCHed content was read back' : 'read-back did not contain the edit marker', evidence: [`message=${jump(firstPosted.channel, firstPosted.messageId)}`, `PATCH attempts=${discordCount.patchAttempts}`] };
  });
}
async function checkC5() {
  await perform('C5', 'delivery failure handling', async () => {
    if (!env.DISCORD_NOACCESS_CHANNEL_ID) return { status: 'not-tested', reason: 'DISCORD_NOACCESS_CHANNEL_ID is not set, so no inaccessible-channel case was authorized', evidence: [] };
    if (!c2Passed) return { status: 'blocked', reason: 'C2 did not pass', evidence: [] };
    const channel = env.DISCORD_NOACCESS_CHANNEL_ID, stamp = Date.now(), tag = `harness-noaccess-${stamp}`, marker = `LIVE-PROOF-NOACCESS-${stamp}`;
    updateDestination(channel);
    try {
      const created = await createRelease(tag, `Controlled failure proof.\n${marker}`);
      if (!created.ok) return { status: 'fail', reason: `failure-test release creation failed: ${created.error}`, evidence: [] };
      const result = await proofCycle();
      const row = announcementRows().find(item => item.content.includes(marker));
      const networkHit = httpEvidence.some(line => line.includes(`/channels/${channel}/messages`) && line.startsWith('POST'));
      const ok = row && ['failed', 'ambiguous'].includes(row.state) && result.failed.length > 0 && !networkHit;
      return { status: ok ? 'pass' : 'fail', reason: ok ? "the non-allow-listed inaccessible destination was held without a Discord POST; this validates safe failure handling but not Discord's permission response" : 'the failure was not held as expected or a network POST was attempted', evidence: [`row state=${row?.state ?? 'missing'}`, `worker failures=${result.failed.length}`, `network POST to destination=${networkHit}`] };
    } finally { updateDestination(testChannel); }
  });
}
const cfProjects = ['1687734', '1689020', '1699446'];
let cfAvailable = false;
async function checkC6() {
  await perform('C6', 'CurseForge baselines do not replay', async () => {
    if (!env.CURSEFORGE_API_KEY) return { status: 'not-tested', reason: 'CURSEFORGE_API_KEY is absent; CurseForge checks were not run', evidence: [] };
    const counts = {};
    for (const project of cfProjects) counts[project] = await baselineCurseforge(project);
    const beforeAttempts = discordCount.attempts, result = await proofCycle(), rows = cfAnnouncementRows(), seen = cfSeenCounts();
    const ok = result.failed.length === 0 && rows.length === 0 && discordCount.attempts === beforeAttempts;
    cfAvailable = ok;
    return { status: ok ? 'pass' : 'fail', reason: ok ? 'all owner projects baselined without posts' : 'CurseForge baseline posted, queued, or failed', evidence: [`eligible file counts=${JSON.stringify(counts)}`, `seen file counts=${JSON.stringify(seen)}`, `cf announcement rows=${rows.length}`, `worker failures=${result.failed.length}`] };
  });
}
function rawCfFiles(data) {
  const files = new Map(), pages = Array.isArray(data?.filePages) ? data.filePages : [];
  for (const page of pages) for (const raw of Array.isArray(page?.data) ? page.data : []) {
    if (raw && typeof raw === 'object' && raw.id !== undefined) files.set(String(raw.id), { fileStatus: raw.fileStatus, isAvailable: raw.isAvailable, fileDate: raw.fileDate });
  }
  return files;
}
async function checkC7() {
  await perform('C7', 'new public CurseForge file', async () => {
    if (!env.CURSEFORGE_API_KEY) return { status: 'not-tested', reason: 'CURSEFORGE_API_KEY is absent; CurseForge checks were not run', evidence: [] };
    if (!cfAvailable) return { status: 'blocked', reason: 'C6 did not pass', evidence: [] };
    if (env.CF_PROOF_WAIT !== '1') return { status: 'not-tested', reason: 'CF_PROOF_WAIT=1 is not set; the harness never uploads or fabricates CurseForge files', evidence: [] };
    const initial = new Set(), transitions = new Map();
    for (const project of cfProjects) {
      const data = await readCurseforge(project);
      for (const id of scanFiles(project, data, { types: ['release'] }).keys()) initial.add(`${project}:${id}`);
    }
    for (let attempt = 1; attempt <= 6; attempt++) {
      for (const project of cfProjects) {
        const data = await readCurseforge(project), raw = rawCfFiles(data), eligible = scanFiles(project, data, { types: ['release'] });
        for (const [id, state] of raw) {
          const key = `${project}:${id}`;
          if (initial.has(key)) continue;
          const history = transitions.get(key) ?? [];
          if (!history.length || JSON.stringify(history[history.length - 1]) !== JSON.stringify(state)) history.push({ ...state, seenAt: iso(), attempt });
          transitions.set(key, history);
          const file = [...eligible.entries()].find(([fileId]) => String(fileId) === id)?.[1];
          if (!file) continue;
          const before = discordCount.posts.length, result = await proofCycle();
          const rows = cfAnnouncementRows().filter(row => row.project_id === project && String(row.file_id) === id);
          const ok = result.failed.length === 0 && rows.length === 1 && rows[0].state === 'sent' && discordCount.posts.length === before + 1;
          return { status: ok ? 'pass' : 'fail', reason: ok ? 'a genuinely new public file was announced' : 'the new file was not announced exactly once', evidence: [`project=${project}`, `file=${id}`, `transitions=${JSON.stringify(history)}`, `posts before=${before}`, `posts after=${discordCount.posts.length}`] };
        }
      }
      if (attempt < 6) await sleep(pollDelay);
    }
    return { status: 'not-tested', reason: 'no genuinely new public file appeared within the bounded polling window', evidence: [`projects=${cfProjects.join(',')}`, 'attempts=6'] };
  });
}
async function checkC8() {
  await perform('C8', 'paired CurseForge/GitHub edit', async () => ({ status: 'not-tested', reason: 'paired-edit proof requires a future real CurseForge changelog to link the harness GitHub release; the harness cannot edit owner CurseForge changelogs, and putting a CurseForge link in GitHub release notes is the reverse direction and proves nothing', evidence: [] }));
}
async function checkC9() {
  await perform('C9', 'backup and restore', async () => {
    const before = { github: announcementRows().length, curseforge: cfAnnouncementRows().length, seen: JSON.stringify(cfSeenCounts()) };
    const file = join(workDir, 'backup.db');
    backup(dbPath, file);
    restore(file, dbPath, { force: true });
    const db = new DatabaseSync(dbPath, { readOnly: true });
    let integrity;
    try { integrity = db.prepare('PRAGMA quick_check').get()?.quick_check; } finally { db.close(); }
    const after = { github: announcementRows().length, curseforge: cfAnnouncementRows().length, seen: JSON.stringify(cfSeenCounts()) };
    const ok = integrity === 'ok' && JSON.stringify(before) === JSON.stringify(after);
    return { status: ok ? 'pass' : 'fail', reason: ok ? 'verified backup restored with announcement rows retained' : 'restore integrity or row counts differed', evidence: [`integrity=${integrity}`, `before=${JSON.stringify(before)}`, `after=${JSON.stringify(after)}`] };
  });
}
function secretsInBuffer(buffer) {
  const found = [];
  for (const [name, secret] of secretEntries) if (secret.length >= 4 && buffer.includes(secret)) found.push(name);
  return found;
}
async function checkC10() {
  await perform('C10', 'secret redaction', async () => {
    const captured = rawArtifacts.join('\n') + '\n' + JSON.stringify(checks) + '\n' + httpEvidence.join('\n');
    const found = secretsInBuffer(captured);
    for (const file of [dbPath, join(workDir, 'backup.db'), `${dbPath}.pre-restore`]) if (existsSync(file)) for (const name of secretsInBuffer(readFileSync(file))) if (!found.includes(name)) found.push(name);
    const ok = found.length === 0;
    return { status: ok ? 'pass' : 'fail', reason: ok ? 'no secret env values appeared in captured text, report evidence, or database bytes' : `secret values appeared in captured artifacts for env vars: ${found.join(', ')}`, evidence: [`secret env vars scanned=${secretEntries.length}`, `captured strings=${rawArtifacts.length}`, `HTTP records=${httpEvidence.length}`] };
  });
}
async function checkC11() {
  await perform('C11', 'cleanup', async () => {
    const errors = [];
    for (const tag of createdTags) {
      const deleted = await gh(['release', 'delete', tag, '-R', repo, '--cleanup-tag', '--yes']);
      if (!deleted.ok) errors.push(`${tag}: ${deleted.error}`);
    }
    const ok = errors.length === 0;
    return { status: ok ? 'pass' : 'fail', reason: ok ? 'harness releases/tags were removed; Discord messages were intentionally left as evidence' : `cleanup failed: ${errors.join('; ')}`, evidence: [`created tags=${createdTags.length}`, 'Discord messages deleted=0'] };
  });
}
function markdownCell(value) { return String(value).replaceAll('|', '\\|').replace(/\r?\n/g, '<br>'); }
async function commitSha() {
  try { return (await execFileAsync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })).stdout.trim(); } catch { return 'unknown'; }
}
function reportText(commit, date) {
  const names = ['DISCORD_BOT_TOKEN', 'DISCORD_TEST_CHANNEL_ID', 'DISCORD_ALERT_CHANNEL_ID', 'DISCORD_GUILD_ID', 'GITHUB_TEST_REPO', 'GITHUB_TOKEN', 'CURSEFORGE_API_KEY', 'DISCORD_NOACCESS_CHANNEL_ID', 'CF_PROOF_WAIT', 'LIVE_PROOF_CONFIRM_REPO'];
  const lines = [
    `# Live proof evidence — ${date}`, '',
    `- Date: ${iso()}`,
    `- Commit: ${commit}`,
    `- Node: ${process.version}`,
    `- Mode: ${dryRunStub ? 'dry-run-stub (local service substitutes; not live evidence)' : 'live'}`,
    `- GitHub test repository: ${repo}`, '',
    '## Environment presence (values intentionally omitted)', '',
    '| Variable | Present |', '| --- | --- |',
    ...names.map(name => `| ${name} | ${env[name] ? 'yes' : 'no'} |`), '',
    '## Checks', '',
    '| Check | Status | Started | Ended | Evidence / reason |', '| --- | --- | --- | --- | --- |',
    ...checks.map(check => `| ${check.id} ${markdownCell(check.title)} | ${check.status} | ${check.started} | ${check.ended} | ${markdownCell([check.reason, ...check.evidence].filter(Boolean).join('; '))} |`),
    '', '## Command evidence', '',
    ...commandEvidence.map(line => `- ${line}`), '',
    '## HTTP evidence', '',
    ...httpEvidence.map(line => `- ${line}`), '',
    '## Not verified', ''
  ];
  const incomplete = checks.filter(check => check.status !== 'pass');
  if (!incomplete.length) lines.push('- None.');
  else for (const check of incomplete) lines.push(`- ${check.id} ${check.title}: ${check.status} — ${check.reason}`);
  lines.push('', `RESULT: ${incomplete.length ? 'INCOMPLETE' : 'COMPLETE'}`, '');
  return scrub(lines.join('\n'));
}
async function main() {
  for (const check of [checkC1, checkC2, checkC3, checkC4, checkC5, checkC6, checkC7, checkC8, checkC9, checkC10, checkC11]) await check();
  const date = new Date().toISOString().slice(0, 10), commit = await commitSha(), report = reportText(commit, date);
  for (const [, secret] of secretEntries) if (secret && report.includes(secret)) throw new Error('internal redaction failure; report was not written');
  let directory;
  if (dryRunStub) directory = mkdtempSync(join(tmpdir(), 'live-proof-report-'));
  else { directory = join('docs', 'research'); mkdirSync(directory, { recursive: true }); }
  const file = join(directory, `live-proof-${date}.md`);
  writeFileSync(file, report);
  console.log(`Live proof evidence report: ${file}\n\n${report}`);
  rmSync(workDir, { recursive: true, force: true });
  if (checks.some(check => check.status === 'fail' || check.status === 'blocked')) process.exitCode = 1;
}
main().catch(error => {
  console.error(scrub(`Live proof harness failed before completing evidence collection: ${error instanceof Error ? error.message : error}`));
  process.exitCode = 1;
});
