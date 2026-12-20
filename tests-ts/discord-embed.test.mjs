import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { baseline } from '../dist/baseline.js';
import { enqueue, deliver, text } from '../dist/announce.js';
import { render } from '../dist/curseforge.js';
import { embedPayload, LookError } from '../dist/discord-embed.js';
import { setLook, showLook } from '../dist/looks.js';

const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'mcp-embed-')); dirs.push(dir); return dir; };
const release = (id, extra = {}) => ({ id: String(id), draft: false, prerelease: false, published_at: `2026-01-0${id}T00:00:00Z`, tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, name: `Version ${id}`, body: 'Fixed the gate.', ...extra });
const cfFile = (extra = {}) => ({
  id: 11n, displayName: 'Gatehouse 1.2.2', fileName: 'gatehouse-1.2.2-neoforge.jar', releaseType: 'beta', fileStatus: 4,
  fileDate: '2026-01-02T00:00:00Z', gameVersions: ['1.21.1', 'NeoForge', 'Server', 'Client', 'Java 21'],
  downloadUrl: 'https://edge.forgecdn.net/files/1/11/gatehouse-1.2.2-neoforge.jar',
  sourceUrl: 'https://www.curseforge.com/minecraft/mc-mods/gatehouse/files/11', isAvailable: true, ...extra
});
const buttons = payload => payload.components?.[0].components.map(button => [button.label, button.url]) ?? [];

test('a GitHub announcement becomes an embed with a GitHub button, no em-dash title and mentions off', () => {
  const { content } = text('owner/repo', release(2), 'Gatehouse');
  const payload = embedPayload(content);
  assert.equal(payload.content, '');
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
  assert.equal(payload.embeds[0].title, 'Gatehouse: Version 2 (v2)');
  assert.equal(payload.embeds[0].title.includes('—'), false);
  assert.equal(payload.embeds[0].description, 'Fixed the gate.');
  assert.equal(payload.embeds[0].url, 'https://github.com/owner/repo/releases/tag/v2');
  assert.deepEqual(buttons(payload), [['GitHub release', 'https://github.com/owner/repo/releases/tag/v2']]);
  assert.equal(payload.embeds[0].fields, undefined);
});

test('a CurseForge announcement fills Minecraft, loader, Java, release type and file fields and drops client/server tags', () => {
  const { content } = render(cfFile(), { displayName: 'Gatehouse' }, '<p>New <b>gate</b> sounds.</p>');
  const embed = embedPayload(content).embeds[0];
  assert.equal(embed.title, 'Gatehouse: Gatehouse 1.2.2');
  assert.equal(embed.description, 'New gate sounds.');
  assert.deepEqual(embed.fields, [
    { name: 'Minecraft', value: '1.21.1', inline: true },
    { name: 'Loader', value: 'NeoForge', inline: true },
    { name: 'Release type', value: 'Beta', inline: true },
    { name: 'Java', value: 'Java 21', inline: true },
    { name: 'File', value: 'gatehouse-1.2.2-neoforge.jar', inline: false }
  ]);
  assert.deepEqual(buttons(embedPayload(content)), [
    ['Download', 'https://edge.forgecdn.net/files/1/11/gatehouse-1.2.2-neoforge.jar'],
    ['CurseForge', 'https://www.curseforge.com/minecraft/mc-mods/gatehouse/files/11']
  ]);
});

test('a merged GitHub plus grouped CurseForge post gets one button per link and file names as labels', () => {
  const gh = text('owner/repo', release(2), 'Gatehouse').content;
  const cf = 'Gatehouse — Gatehouse 1.2.2\nNotes\nFiles:\n- gatehouse-fabric.jar: https://www.curseforge.com/minecraft/mc-mods/gatehouse/files/11\n- gatehouse-forge.jar: https://www.curseforge.com/minecraft/mc-mods/gatehouse/files/12\nCompatibility: 1.21.1, Fabric, Forge\n';
  const payload = embedPayload(`${gh}\n\n${cf}`);
  assert.deepEqual(buttons(payload).map(([label]) => label), ['GitHub release', 'gatehouse-fabric.jar', 'gatehouse-forge.jar']);
  assert.deepEqual(payload.embeds[0].fields.map(field => [field.name, field.value]), [['Minecraft', '1.21.1'], ['Loader', 'Fabric, Forge']]);
  assert.equal(payload.embeds[0].description.includes('Files:'), false);
});

test('link-like lines inside the notes, unknown hosts and http links stay text', () => {
  const notes = 'Download: https://github.com/owner/repo/archive.zip\nMore notes\n- Fixed crash: https://github.com/owner/repo/issues/5';
  const { content } = text('owner/repo', release(2, { body: notes }), 'Gatehouse');
  const payload = embedPayload(content);
  assert.equal(payload.embeds[0].description, notes);
  assert.deepEqual(buttons(payload), [['GitHub release', 'https://github.com/owner/repo/releases/tag/v2']]);
  const hostile = embedPayload('Mod — 1.0\nNotes\nFull file: https://evil.example/files/1\nDownload: http://edge.forgecdn.net/x.jar');
  assert.equal(hostile.components, undefined);
  assert.match(hostile.embeds[0].description, /evil\.example/);
  assert.match(hostile.embeds[0].description, /http:\/\/edge/);
});

test('the look adds color, banner and logo; limits are respected', () => {
  const payload = embedPayload(`${'T'.repeat(400)}\n${'n'.repeat(1500)}`, { color: 0x3ba55c, imageUrl: 'https://raw.githubusercontent.com/o/r/main/banner.png', thumbnailUrl: 'https://raw.githubusercontent.com/o/r/main/logo.png' });
  const embed = payload.embeds[0];
  assert.equal(embed.color, 0x3ba55c);
  assert.deepEqual(embed.image, { url: 'https://raw.githubusercontent.com/o/r/main/banner.png' });
  assert.deepEqual(embed.thumbnail, { url: 'https://raw.githubusercontent.com/o/r/main/logo.png' });
  assert.equal(embed.title.length, 256);
  assert.equal(embedPayload('').embeds[0].title, 'New release');
});

test('looks are validated, stored per source, shown, merged and cleared', () => {
  const db = join(temp(), 'state.db');
  assert.deepEqual(setLook(db, 'github', 'Owner/Repo', { color: '#3BA55C', imageUrl: 'https://example.com/banner.png' }), { color: 0x3ba55c, imageUrl: 'https://example.com/banner.png' });
  assert.deepEqual(setLook(db, 'github', 'owner/repo', { thumbnailUrl: 'https://example.com/logo.png' }), { color: 0x3ba55c, imageUrl: 'https://example.com/banner.png', thumbnailUrl: 'https://example.com/logo.png' });
  assert.deepEqual(showLook(db, 'curseforge', '1689020'), {});
  for (const bad of [{ color: 'green' }, { imageUrl: 'http://example.com/a.png' }, { imageUrl: 'https://user:pw@example.com/a.png' }, { thumbnailUrl: `https://example.com/${'a'.repeat(600)}` }, {}])
    assert.throws(() => setLook(db, 'github', 'owner/repo', bad), LookError);
  assert.throws(() => setLook(db, 'curseforge', 'abc', { color: '#000000' }), LookError);
  setLook(db, 'github', 'owner/repo', null);
  assert.deepEqual(showLook(db, 'github', 'owner/repo'), {});
});

test('delivery hands the stored look to the sink; sources without one send none', async () => {
  const db = join(temp(), 'state.db');
  const fixture = releases => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases, next: null }] });
  baseline(db, 'owner/repo', false, () => fixture([release(1)]));
  const sink = Object.assign(message => { messages.push(message); return { state: 'sent', messageId: '123456789012345678' }; }, { outboxId: '00000000-0000-4000-8000-000000000001' });
  const messages = [];
  enqueue(db, 'owner/repo', '123456789012345678', fixture([release(1), release(2)]));
  await deliver(db, 'owner/repo', sink);
  assert.equal(messages[0].look, undefined);
  setLook(db, 'github', 'owner/repo', { color: '#112233' });
  enqueue(db, 'owner/repo', '123456789012345678', fixture([release(1), release(2), release(3)]));
  await deliver(db, 'owner/repo', sink);
  assert.deepEqual(messages[1].look, { color: 0x112233 });
  assert.deepEqual(messages[1].allowedMentions, { parse: [] });
});
