import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestDue, digestMessage, digestText } from '../dist/digest.js';

const item = (projectId, fileId, name, title) => ({ projectId, fileId: BigInt(fileId), name, title, channel: '200000000000000002', messageId: String(500000000000000000n + BigInt(fileId)) });

test('the digest lists each mod once, newest file, with a jump link and a count of extra files', () => {
  const text = digestText([item('1', 1, 'Ores', 'Ores 1.0'), item('1', 2, 'Ores', 'Ores 1.1'), item('2', 3, 'Boats', 'Boats 2.0')], '900000000000000000', new Date('2026-12-21T18:00:00Z'));
  assert.equal(text, '**Mod updates, 21 December**\n2 mods got updates. Full notes are in each mod\'s channel.\n\n'
    + '- **Ores**: Ores 1.1 (+1 more) https://discord.com/channels/900000000000000000/200000000000000002/500000000000000002\n'
    + '- **Boats**: Boats 2.0 https://discord.com/channels/900000000000000000/200000000000000002/500000000000000003');
  assert.equal(digestText([], undefined, new Date()), null);
});

test('the digest stays under the Discord limit however many mods update', () => {
  const many = Array.from({ length: 60 }, (_, index) => item(String(index), index + 1, `Mod number ${index}`, 'x'.repeat(80)));
  const text = digestText(many, '900000000000000000', new Date('2026-12-21T18:00:00Z'));
  assert.ok(text.length <= 1960);
  assert.match(text, /…and \d+ more\.$/);
});

test('a digest is due once a day after the hour, and only when there is something to list', () => {
  const evening = new Date('2026-12-21T18:05:00Z'), morning = new Date('2026-12-21T09:00:00Z');
  assert.equal(digestDue(evening, 17, null, 2), true);
  assert.equal(digestDue(evening, 17, '2026-12-20', 2), true);
  assert.equal(digestDue(evening, 17, '2026-12-21', 2), false);
  assert.equal(digestDue(morning, 17, null, 2), false);
  assert.equal(digestDue(evening, 17, null, 0), false);
});

test('only the configured role can be pinged', () => {
  assert.deepEqual(digestMessage('hi'), { content: 'hi', allowed_mentions: { parse: [] } });
  assert.deepEqual(digestMessage('hi', '700000000000000007'), { content: '<@&700000000000000007>\nhi', allowed_mentions: { parse: [], roles: ['700000000000000007'] } });
  assert.throws(() => digestMessage('hi', 'everyone'), /role ID/);
});

test('an AI headline becomes the mod line, and a title that already names the mod is not repeated', () => {
  const ai = { ...item('1', 1, 'Straja', 'Straja 1.2.0'), summary: 'English first, Romanian as a translation' };
  const text = digestText([ai, item('2', 2, 'Boats', 'boats-2.0')], undefined, new Date('2026-12-23T18:00:00Z'));
  assert.match(text, /^- \*\*Straja 1\.2\.0\*\*: English first, Romanian as a translation\. <#200000000000000002>$/m);
  assert.match(text, /^- \*\*Boats\*\*: boats-2\.0 <#200000000000000002>$/m);
});
