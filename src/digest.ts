import { DatabaseSync } from 'node:sqlite';

/** A once-a-day summary of the release posts that went out in each mod's own channel.
 *  Full notes stay in the mod channels; the digest gives the main announcements channel one short line per mod
 *  with a jump link, so a busy release day is one message instead of one per mod. */
export type DigestItem = { projectId: string; fileId: bigint; name: string; title: string; channel: string; messageId: string; summary?: string };

function schema(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS digest_items (project_id TEXT NOT NULL, file_id INTEGER NOT NULL, digested_at REAL NOT NULL, PRIMARY KEY(project_id, file_id));');
}
/** Sent CurseForge announcements that no digest has listed yet, oldest first. */
export function pendingDigestItems(path: string): DigestItem[] {
  const db = new DatabaseSync(path);
  try {
    schema(db);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cf_announcements'").get()) return [];
    const query = db.prepare(`SELECT a.project_id, a.file_id, a.content, a.channel, a.message_id, s.display_name FROM cf_announcements a
      JOIN cf_sources s ON s.project_id = a.project_id
      WHERE a.state = 'sent' AND a.message_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM digest_items d WHERE d.project_id = a.project_id AND d.file_id = a.file_id)
      ORDER BY a.published, a.file_id`);
    query.setReadBigInts(true);
    return query.all().map(row => {
      const [heading = '', second = ''] = String(row.content).split('\n'), name = String(row.display_name);
      const title = (heading.includes(' — ') ? heading.slice(heading.indexOf(' — ') + 3) : heading).replace(/\.jar$/i, '');
      // AI-written posts put a bold one-line headline under the heading; it becomes the mod's line in the digest.
      const headline = /^\*\*([^*\n]{1,120})\*\*$/.exec(second.trim())?.[1]?.trim();
      return { projectId: String(row.project_id), fileId: row.file_id as bigint, name, title: title.trim() || name, channel: String(row.channel), messageId: String(row.message_id), ...(headline ? { summary: headline } : {}) };
    });
  } finally { db.close(); }
}
export function markDigested(path: string, items: DigestItem[], now = Date.now() / 1000): void {
  const db = new DatabaseSync(path);
  try {
    schema(db);
    const insert = db.prepare('INSERT OR IGNORE INTO digest_items VALUES (?,?,?)');
    db.exec('BEGIN IMMEDIATE');
    try { for (const item of items) insert.run(item.projectId, item.fileId, now); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
}
/** One line per mod (its newest file), linking to the post in the mod's channel. Fits Discord's 2,000-character limit. */
export function digestText(items: DigestItem[], guild: string | undefined, date: Date): string | null {
  if (!items.length) return null;
  const latest = new Map<string, { item: DigestItem; count: number }>();
  for (const item of items) latest.set(item.projectId, { item, count: (latest.get(item.projectId)?.count ?? 0) + 1 });
  const day = date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
  const mods = latest.size;
  const head = `**Mod updates, ${day}**\n${mods === 1 ? 'One mod' : `${mods} mods`} got ${mods === 1 ? 'an update' : 'updates'}. Full notes are in each mod's channel.\n`;
  const lines: string[] = [];
  for (const { item, count } of latest.values()) {
    const link = guild ? `https://discord.com/channels/${guild}/${item.channel}/${item.messageId}` : `<#${item.channel}>`;
    const more = count > 1 ? ` (+${count - 1} more)` : '';
    const label = item.title.toLowerCase().startsWith(item.name.toLowerCase()) ? item.title : `${item.name} ${item.title}`;
    lines.push((item.summary ? `- **${label}**${more}: ${item.summary}. ${link}` : `- **${item.name}**: ${item.title}${more} ${link}`).slice(0, 300));
  }
  let text = head;
  for (const [index, line] of lines.entries()) {
    const rest = lines.length - index;
    if (text.length + line.length + 1 > 1950) { text += `\n…and ${rest} more.`; break; }
    text += `\n${line}`;
  }
  return text;
}

/** The UTC day (YYYY-MM-DD) of the newest digest that was posted, if any. One digest a day at most. */
export function lastDigestDay(path: string): string | null {
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS digest_posts (day TEXT PRIMARY KEY, message_id TEXT NOT NULL, posted_at REAL NOT NULL);');
    const row = db.prepare('SELECT day FROM digest_posts ORDER BY day DESC LIMIT 1').get();
    return row ? String(row.day) : null;
  } finally { db.close(); }
}
export function recordDigest(path: string, day: string, messageId: string, items: DigestItem[], now = Date.now() / 1000): void {
  markDigested(path, items, now);
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS digest_posts (day TEXT PRIMARY KEY, message_id TEXT NOT NULL, posted_at REAL NOT NULL);');
    db.prepare('INSERT OR REPLACE INTO digest_posts VALUES (?,?,?)').run(day, messageId, now);
  } finally { db.close(); }
}
/** Whether a digest is due: there is something to list, the configured UTC hour has passed, and none went out today. */
export function digestDue(now: Date, hourUtc: number, lastDay: string | null, pending: number): boolean {
  return pending > 0 && now.getUTCHours() >= hourUtc && lastDay !== now.toISOString().slice(0, 10);
}
const snowflake = /^[1-9][0-9]{16,19}$/;
/** Prefix the digest with one role mention. Only that role can be pinged: never @everyone, @here or users. */
export function digestMessage(text: string, role?: string): { content: string; allowed_mentions: { parse: []; roles?: string[] } } {
  if (role !== undefined && !snowflake.test(role)) throw new Error('digest.mentionRole must be a Discord role ID');
  return role ? { content: `<@&${role}>\n${text}`, allowed_mentions: { parse: [], roles: [role] } } : { content: text, allowed_mentions: { parse: [] } };
}
