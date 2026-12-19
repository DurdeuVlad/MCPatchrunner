import { discordSinkFromEnv } from './discord-rest.js';

try {
  const channel = process.env.DISCORD_TEST_CHANNEL_ID?.trim();
  if (!process.env.DISCORD_BOT_TOKEN || !channel) throw new Error('DISCORD_BOT_TOKEN and DISCORD_TEST_CHANNEL_ID are required');
  const sink = discordSinkFromEnv(process.env);
  const content = `[LIVE TEST] MCPatchrunner Discord REST sink ${new Date().toISOString()}`;
  const sent = await sink({ channel, content, allowedMentions: { parse: [] } });
  if (sent.state !== 'sent') throw new Error(`Live Discord test post did not complete: ${sent.state}`);
  const edited = await sink.edit!(sent.messageId, { channel, content: `${content} (edited)`, allowedMentions: { parse: [] } });
  if (edited.state !== 'sent') throw new Error(`Live Discord test edit did not complete: ${edited.state}`);
  console.log(`Live Discord test message sent and edited: ${sent.messageId}`);
} catch (error) { console.error(`Live Discord test failed: ${error instanceof Error ? error.message : 'unknown error'}`); process.exitCode = 1; }
