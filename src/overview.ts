/** Read model for the dashboard: source status, open health alerts and the most recent announcements. Contains no credentials. */
import { DatabaseSync } from 'node:sqlite';
import { BaselineError } from './baseline.js';
import { openAlerts, redact, type OpenAlert } from './health.js';
import { sourceStatus, type SourceStatus } from './sources.js';

export type RecentAnnouncement = { provider: 'github' | 'curseforge'; source: string; itemId: string; state: string; published: string; channel: string; excerpt: string };
export type Overview = { sources: SourceStatus[]; alerts: OpenAlert[]; recent: RecentAnnouncement[]; attention: number };

const excerpt = (content: string) => content.split(/\r?\n/).find(line => line.trim())?.trim().slice(0, 160) ?? '';
export function overview(path: string, limit = 20): Overview {
  const sources = sourceStatus(path), alerts = openAlerts(path), db = new DatabaseSync(path);
  try {
    const rows = (sql: string, provider: RecentAnnouncement['provider']) => { const q = db.prepare(sql); q.setReadBigInts(true); return q.all().map(r => ({ provider, source: String(r.owner), itemId: String(r.id), state: String(r.state), published: String(r.published), channel: String(r.channel), excerpt: excerpt(String(r.content)) })); };
    const recent = [
      ...rows(`SELECT repository AS owner, release_id AS id, state, published, channel, content FROM announcements ORDER BY published DESC LIMIT ${Math.trunc(limit)}`, 'github'),
      ...rows(`SELECT project_id AS owner, file_id AS id, state, published, channel, content FROM cf_announcements ORDER BY published DESC LIMIT ${Math.trunc(limit)}`, 'curseforge')
    ].sort((a, b) => Date.parse(b.published) - Date.parse(a.published) || a.source.localeCompare(b.source)).slice(0, limit);
    const attention = sources.filter(s => !s.enabled || s.announcements.failed || s.announcements.ambiguous).length + alerts.length;
    return { sources, alerts, recent, attention };
  } finally { db.close(); }
}

export type AnnouncementRow = RecentAnnouncement & { messageId: string | null; reason: string | null; retryable: boolean; needsReview: boolean };
const STATES = ['queued', 'inflight', 'sent', 'ambiguous', 'failed'];
/** Recorded jobs with destination, timestamps, message ID and a redacted reason. Only definitively failed jobs are retryable; ambiguous ones need review. */
export function announcements(path: string, options: { state?: string; limit?: number } = {}): AnnouncementRow[] {
  const { state, limit = 100 } = options;
  if (state !== undefined && !STATES.includes(state)) throw new BaselineError('Unknown announcement state');
  sourceStatus(path);
  const db = new DatabaseSync(path);
  try {
    const where = state ? ' WHERE state=?' : '', args = state ? [state] : [];
    const rows = (table: string, owner: string, id: string, provider: RecentAnnouncement['provider']) => {
      const q = db.prepare(`SELECT ${owner} AS owner, ${id} AS id, state, published, channel, content, message_id, reason FROM ${table}${where} ORDER BY published DESC LIMIT ${Math.trunc(limit)}`);
      q.setReadBigInts(true);
      return q.all(...args).map((r): AnnouncementRow => ({ provider, source: String(r.owner), itemId: String(r.id), state: String(r.state), published: String(r.published), channel: String(r.channel), excerpt: excerpt(String(r.content)),
        messageId: r.message_id === null ? null : String(r.message_id), reason: r.reason === null ? null : redact(String(r.reason)), retryable: r.state === 'failed', needsReview: r.state === 'ambiguous' }));
    };
    return [...rows('announcements', 'repository', 'release_id', 'github'), ...rows('cf_announcements', 'project_id', 'file_id', 'curseforge')]
      .sort((a, b) => Date.parse(b.published) - Date.parse(a.published) || a.source.localeCompare(b.source) || a.itemId.localeCompare(b.itemId)).slice(0, limit);
  } finally { db.close(); }
}
