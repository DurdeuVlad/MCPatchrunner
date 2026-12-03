/** Read model for the dashboard: source status, open health alerts and the most recent announcements. Contains no credentials. */
import { DatabaseSync } from 'node:sqlite';
import { openAlerts, type OpenAlert } from './health.js';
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
