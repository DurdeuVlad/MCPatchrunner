/** Single-active polling worker cycle over injected provider clients and an injected Discord sink. No network, scheduler or real provider lives here.
 *  Each source is isolated: transient fetch failures are retried with backoff, persistent ones alert once, and Discord failures raise destination alerts. */
import { DatabaseSync } from 'node:sqlite';
import { deliver as deliverGithub, enqueue as enqueueGithub, transaction, type Sink } from './announce.js';
import { deliver as deliverForge, enqueue as enqueueForge } from './curseforge.js';
import { autoAssociate } from './associations.js';
import { BaselineError } from './baseline.js';
import { ProviderError, redact, runSources, withRetry, type AlertOptions, type Backoff, type Notification } from './health.js';
import { getSource, listSources, type SourceConfig } from './sources.js';

export type Providers = { github(repository: string): Promise<unknown>; curseforge(projectId: string): Promise<unknown> };
export type AiEnhancer = { queuedIds?(path: string, source: SourceConfig): Set<string>; enhance(path: string, source: SourceConfig, data: unknown, priorQueued?: ReadonlySet<string>): Promise<void> };
export type CycleDeps = {
  providers: Providers; sink: Sink; owner: string; now?: () => number; sleep?: (seconds: number) => Promise<void>;
  maxAttempts?: number; backoff?: Backoff; alerts?: AlertOptions; leaseSeconds?: number; log?: (line: string) => void; ai?: AiEnhancer;
};
export type SourceOutcome = { key: string; status: 'paused' | 'delivered'; queued: number; delivery: string };
export type CycleResult = { ran: boolean; reason?: string; outcomes: SourceOutcome[]; notifications: Notification[]; failed: string[] };
const keyOf = (s: SourceConfig) => s.provider === 'github' ? `github:${s.source}` : `curseforge:${s.projectId}`;

function leaseSchema(db: DatabaseSync): void { db.exec('CREATE TABLE IF NOT EXISTS worker_lease (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL, expires_at REAL NOT NULL)'); }
/** Take the single worker lease unless another owner holds an unexpired one. */
export function acquireLease(path: string, owner: string, now: number, ttlSeconds: number): boolean {
  const db = new DatabaseSync(path);
  try {
    leaseSchema(db);
    return transaction(db, () => {
      const row = db.prepare('SELECT owner,expires_at FROM worker_lease WHERE id=1').get();
      if (row && row.owner !== owner && Number(row.expires_at) > now) return false;
      db.prepare('INSERT INTO worker_lease(id,owner,expires_at) VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at').run(owner, now + ttlSeconds);
      return true;
    });
  } finally { db.close(); }
}
export function releaseLease(path: string, owner: string): void {
  const db = new DatabaseSync(path);
  try { leaseSchema(db); db.prepare('DELETE FROM worker_lease WHERE id=1 AND owner=?').run(owner); } finally { db.close(); }
}
/** Wrap the sink so definitive and uncertain Discord outcomes are observed; the wrapped sink still returns each outcome unchanged. */
function observe(sink: Sink, seen: string[]): Sink {
  const wrapped = (async message => { try { const outcome = await sink(message); if (outcome.state === 'failed' || outcome.state === 'ambiguous') seen.push(outcome.reason); return outcome; } catch (error) { seen.push('Discord send rejected'); throw error; } }) as Sink;
  wrapped.outboxId = sink.outboxId;
  if (sink.edit) wrapped.edit = async (id, message) => { try { const outcome = await sink.edit!(id, message); if (outcome.state === 'failed' || outcome.state === 'ambiguous') seen.push(outcome.reason); return outcome; } catch (error) { if (!(error instanceof BaselineError)) seen.push('Discord edit rejected'); throw error; } };
  return wrapped;
}

/** One polling pass over every configured source. Returns notifications for the caller to post to the private admin channel. */
export async function runCycle(path: string, deps: CycleDeps): Promise<CycleResult> {
  const now = deps.now ?? (() => Date.now() / 1000), sleep = deps.sleep ?? ((s: number) => new Promise<void>(r => setTimeout(r, s * 1000)));
  if (!acquireLease(path, deps.owner, now(), deps.leaseSeconds ?? 300)) return { ran: false, reason: 'Another worker holds the lease', outcomes: [], notifications: [], failed: [] };
  try {
    const sources = new Map(listSources(path).map(s => [keyOf(s), s]));
    const orderedKeys = [...sources.values()].sort((a, b) => a.provider === b.provider ? 0 : a.provider === 'github' ? -1 : 1).map(keyOf);
    const fetched = new Map<string, unknown>();
    const failures: string[] = [], outcomes: SourceOutcome[] = [];
    const { notifications, results } = await runSources(path, orderedKeys, async key => {
      const source = sources.get(key)!;
      if (!source.enabled) return { key, status: 'paused', queued: 0, delivery: 'paused' } as SourceOutcome;
      const data = await withRetry(() => source.provider === 'github' ? deps.providers.github(source.source) : deps.providers.curseforge(source.projectId), { sleep, ...(deps.maxAttempts === undefined ? {} : { maxAttempts: deps.maxAttempts }), ...(deps.backoff ? { backoff: deps.backoff } : {}) });
      fetched.set(key, data);
      const current = getSource(path, source.provider === 'github' ? { provider: 'github', source: source.source } : { provider: 'curseforge', projectId: source.projectId });
      if (!current.enabled) return { key, status: 'paused', queued: 0, delivery: 'paused' } as SourceOutcome;
      const seen: string[] = [], sink = observe(deps.sink, seen);
      let priorQueued: ReadonlySet<string> | undefined;
      try { priorQueued = deps.ai?.queuedIds?.(path, source) ?? new Set<string>(); } catch (error) { deps.log?.(`AI enhancement skipped: ${redact(error instanceof Error ? error.message : 'unknown error')}`); }
      const queued = source.provider === 'github' ? enqueueGithub(path, source.source, source.channel, data) : enqueueForge(path, source.projectId, () => data);
      if (priorQueued) try { await deps.ai?.enhance(path, source, data, priorQueued); } catch (error) { deps.log?.(`AI enhancement failed: ${redact(error instanceof Error ? error.message : 'unknown error')}`); }
      if (source.provider === 'curseforge') autoAssociate(path, source.projectId, repository => {
        const paired = fetched.get(`github:${repository}`);
        if (paired === undefined) throw new Error('paired GitHub data is unavailable in this cycle');
        return paired;
      }, () => data, deps.log);
      const delivery = source.provider === 'github' ? await deliverGithub(path, source.source, sink, now()) : await deliverForge(path, source.projectId, sink, now());
      if (seen.length) throw new ProviderError(`Discord delivery problem: ${seen[0]}`, 'destination');
      return { key, status: 'delivered', queued, delivery } as SourceOutcome;
    }, now, deps.alerts);
    for (const key of orderedKeys) { const r = results.get(key); if (r) outcomes.push(r); else failures.push(key); }
    return { ran: true, outcomes, notifications, failed: failures };
  } finally { releaseLease(path, deps.owner); }
}
/** Repeat cycles until `shouldStop()`; the caller supplies sleep so tests and the entrypoint control timing. */
export async function runLoop(path: string, deps: CycleDeps, options: { intervalSeconds: number; shouldStop: () => boolean; onCycle?: (result: CycleResult) => void | Promise<void>; sleep?: (seconds: number) => Promise<void> }): Promise<void> {
  const intervalSleep = options.sleep ?? deps.sleep ?? ((s: number) => new Promise<void>(r => setTimeout(r, s * 1000)));
  while (!options.shouldStop()) { await options.onCycle?.(await runCycle(path, deps)); if (!options.shouldStop()) await intervalSleep(options.intervalSeconds); }
}
