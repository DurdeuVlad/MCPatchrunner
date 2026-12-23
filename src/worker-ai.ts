/** Worker-time AI copy enhancement. It only rewrites rows that remain queued, and every failure leaves the existing basic content in place. */
import { DatabaseSync } from 'node:sqlite';
import { collectEvidence, type EvidencePack } from './evidence.js';
import { generateReport, type ModelProvider } from './luna.js';
import { TERRA_RULES, terraInput, writeAnnouncement } from './terra.js';
import { positiveId, record, scanFixture } from './baseline.js';
import { scanFiles, type CoreFile } from './curseforge.js';
import { effectiveSettings, resolveMode } from './ai-settings.js';
import { budgetAllows, budgetCap, overBudget, pricesFromEnv, recordSpend, type Price } from './ai-spend.js';
import { createOpenAiProvider, MAX_OUTPUT_TOKENS } from './live/openai.js';
import type { SourceConfig, SourceRef } from './sources.js';
import { redact } from './health.js';

type Env = Record<string, string | undefined>;
type Row = { id: bigint; content: string };
const refOf = (source: SourceConfig): SourceRef => source.provider === 'github' ? { provider: 'github', source: source.source } : { provider: 'curseforge', projectId: source.projectId };
function rows(db: DatabaseSync, source: SourceConfig): Row[] {
  const table = source.provider === 'github' ? 'announcements' : 'cf_announcements';
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return [];
  if (source.provider === 'github') {
    const q = db.prepare("SELECT release_id AS id,content FROM announcements WHERE repository=? AND state='queued' ORDER BY published,release_id"); q.setReadBigInts(true);
    return q.all(source.source) as unknown as Row[];
  }
  const q = db.prepare("SELECT file_id AS id,content FROM cf_announcements WHERE project_id=? AND state='queued' ORDER BY published,file_id"); q.setReadBigInts(true);
  return q.all(source.projectId) as unknown as Row[];
}
function rewrite(db: DatabaseSync, source: SourceConfig, id: bigint, basic: string, content: string): void {
  const sql = source.provider === 'github'
    ? "UPDATE announcements SET content=? WHERE repository=? AND release_id=? AND state='queued' AND content=?"
    : "UPDATE cf_announcements SET content=? WHERE project_id=? AND file_id=? AND state='queued' AND content=?";
  db.prepare(sql).run(content, source.provider === 'github' ? source.source : source.projectId, id, basic);
}
function githubItems(source: SourceConfig & { provider: 'github' }, data: unknown): Map<bigint, Record<string, unknown>> {
  const scan = scanFixture(source.source, data, source.filters.includePrereleases), eligible = new Set(scan.releases), out = new Map<bigint, Record<string, unknown>>();
  for (const page of record(data).pages as unknown[]) for (const raw of record(page).releases as unknown[]) {
    const item = record(raw), id = positiveId(item.id);
    if (eligible.has(id)) out.set(id, item);
  }
  return out;
}
function githubPack(source: SourceConfig & { provider: 'github' }, data: unknown, id: bigint): EvidencePack {
  const items = githubItems(source, data), item = items.get(id);
  if (!item) throw new Error('queued release is absent from the current scan');
  const ref = (r: Record<string, unknown>) => ({ id: String(r.id), tag: String(r.tag_name), publishedAt: String(r.published_at), prerelease: r.prerelease === true, draft: r.draft === true });
  return collectEvidence({ repository: { name: source.source, private: false }, releases: [...items.values()].map(ref),
    release: { ...ref(item), name: typeof item.name === 'string' ? item.name : undefined, body: typeof item.body === 'string' ? item.body : null, url: String(item.html_url) } });
}
function members(db: DatabaseSync, projectId: string, id: bigint): bigint[] {
  const q = db.prepare('SELECT member_file_id FROM cf_announcement_members WHERE project_id=? AND file_id=? ORDER BY member_file_id'); q.setReadBigInts(true);
  const found = (q.all(projectId, id) as unknown as { member_file_id: bigint }[]).map(row => row.member_file_id);
  return found.length ? found : [id];
}
function forgePack(source: SourceConfig & { provider: 'curseforge' }, data: unknown, id: bigint): EvidencePack | null {
  const all = scanFiles(source.projectId, data, source.filters), file = all.get(id);
  if (!file) return null;
  const ref = (f: CoreFile) => ({ id: String(f.id), tag: f.displayName, publishedAt: f.fileDate, prerelease: f.releaseType !== 'release', draft: false });
  return collectEvidence({ repository: { name: source.displayName, private: false }, releases: [...all.values()].map(ref),
    release: { ...ref(file), name: file.displayName, body: file.notes ?? '', url: file.sourceUrl } });
}
/** Gather the exact grouped files for context links/compatibility. */
function groupedFiles(source: SourceConfig & { provider: 'curseforge' }, data: unknown, path: string, id: bigint): CoreFile[] {
  const all = scanFiles(source.projectId, data, source.filters), db = new DatabaseSync(path);
  try {
    const files = members(db, source.projectId, id).map(member => all.get(member)).filter((file): file is CoreFile => !!file);
    files.sort((a, b) => Date.parse(a.fileDate) - Date.parse(b.fileDate) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return files.length ? files : [];
  } finally { db.close(); }
}
function makeProvider(path: string, env: Env, roleName: 'luna' | 'terra', credentialEnv: string, model: string, prices: Record<string, Price>, cap: number | undefined, now: () => number): ModelProvider {
  const key = env[credentialEnv];
  if (!key) throw new Error(`The ${roleName} provider is disconnected`);
  const inner = createOpenAiProvider({
    apiKey: key, baseUrl: env.OPENAI_API_BASE, prices,
    onUsage: usage => recordSpend(path, { role: roleName, model: usage.model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costUsd: usage.costUsd }, now)
  });
  return {
    complete: (request, signal) => {
      if (!budgetAllows(path, now(), cap, request.model, Buffer.byteLength(request.input) + Buffer.byteLength(request.instructions), MAX_OUTPUT_TOKENS, prices, env.AI_ALLOW_UNPRICED === '1')) throw new Error('AI budget exhausted');
      return inner.complete(request, signal);
    }
  };
}
/** Current queued IDs, captured before enqueue so only jobs created in this cycle are eligible for AI rewriting. */
export function queuedIds(path: string, source: SourceConfig): Set<string> {
  const db = new DatabaseSync(path);
  try { return new Set(rows(db, source).map(row => row.id.toString())); } finally { db.close(); }
}
/** Enhance newly queued rows for one source using already fetched provider data. This function never throws into the worker cycle. */
export async function enhanceQueuedContent(path: string, source: SourceConfig, data: unknown, env: Env = process.env, log: (line: string) => void = () => {}, now: () => number = () => Date.now() / 1000, priorQueued: ReadonlySet<string> = new Set()): Promise<void> {
  try {
    const settings = effectiveSettings(path, refOf(source));
    if (resolveMode(settings, env).mode !== 'ai' || !settings.luna || !settings.terra) return;
    const cap = budgetCap(env), prices = pricesFromEnv(env);
    if (overBudget(path, now(), cap)) return;
    const lunaModel = env.LUNA_MODEL ?? settings.luna.model, terraModel = env.TERRA_MODEL ?? settings.terra.model;
    const luna = makeProvider(path, env, 'luna', settings.luna.credentialEnv, lunaModel, prices, cap, now);
    const terra = makeProvider(path, env, 'terra', settings.terra.credentialEnv, terraModel, prices, cap, now);
    const db = new DatabaseSync(path);
    try {
      for (const row of rows(db, source)) {
        if (priorQueued.has(row.id.toString())) continue;
        try {
          let pack: EvidencePack, ctx: { displayName: string; tag: string; links: string[]; compatibility?: string; linkLabels?: string[] };
          if (source.provider === 'github') {
            pack = githubPack(source, data, row.id);
            const item = githubItems(source, data).get(row.id)!;
            ctx = { displayName: source.displayName, tag: String(item.tag_name), links: [String(item.html_url)] };
          } else {
            const files = groupedFiles(source, data, path, row.id);
            const built = files.length ? forgePack(source, data, files[0]!.id) : null;
            if (!built || !files.length) continue;
            pack = built;
            ctx = { displayName: source.displayName, tag: files[0]!.displayName, links: files.length === 1 && files[0]!.downloadUrl ? [files[0]!.sourceUrl, files[0]!.downloadUrl] : [...new Set(files.map(file => file.sourceUrl))], linkLabels: files.length === 1 && files[0]!.downloadUrl ? ['Full file', 'Download'] : undefined, compatibility: [...new Set(files.flatMap(file => file.gameVersions))].join(', ') };
          }
          let report = await generateReport(path, pack, { model: lunaModel, instructions: settings.instructions, timeoutMs: settings.luna.timeoutMs }, luna, now);
          const lunaFallback = settings.luna.fallbackModel;
          if (!report.ok && lunaFallback && lunaFallback !== lunaModel) {
            log(`AI evidence report failed on ${lunaModel} (${report.reason}); trying ${lunaFallback}`);
            report = await generateReport(path, pack, { model: lunaFallback, instructions: settings.instructions, timeoutMs: settings.luna.timeoutMs }, luna, now);
          }
          if (!report.ok) { log(`AI evidence report unavailable for ${source.provider} announcement: ${report.reason}`); continue; }
          const terraInstructions = `${TERRA_RULES}\n${settings.instructions}`;
          const terraEstimate = Buffer.byteLength(terraInput(report.report, pack)) + Buffer.byteLength(terraInstructions);
          const write = (model: string) => writeAnnouncement(report.report, pack, ctx, { enabled: true, model, style: settings.instructions, timeoutMs: settings.terra!.timeoutMs,
            overBudget: overBudget(path, now(), cap) || !budgetAllows(path, now(), cap, model, terraEstimate, MAX_OUTPUT_TOKENS, prices, env.AI_ALLOW_UNPRICED === '1') }, terra, row.content);
          let written = await write(terraModel);
          const terraFallback = settings.terra.fallbackModel;
          // Fall back only when the model itself failed (unavailable, timed out, invalid answer), not when AI was skipped on purpose.
          if (written.mode !== 'ai' && terraFallback && terraFallback !== terraModel && written.attempts > 0) {
            log(`AI writing failed on ${terraModel} (${written.reason ?? 'unknown reason'}); trying ${terraFallback}`);
            written = await write(terraFallback);
          }
          if (written.mode === 'ai' && written.content.length <= 2000) rewrite(db, source, row.id, row.content, written.content);
          else if (written.mode !== 'ai') log(`AI announcement writing fell back for ${source.provider}: ${written.reason ?? 'unknown reason'}`);
        } catch (error) { log(`AI enhancement skipped: ${redact(error instanceof Error ? error.message : 'unknown error')}`); }
      }
    } finally { db.close(); }
  } catch (error) { log(`AI enhancement disabled for this cycle: ${redact(error instanceof Error ? error.message : 'unknown error')}`); }
}
/** Process-wide enhancer bound to deployment environment. */
export function createWorkerAi(env: Env, log: (line: string) => void = () => {}, now?: () => number): { queuedIds(path: string, source: SourceConfig): Set<string>; enhance(path: string, source: SourceConfig, data: unknown, priorQueued?: ReadonlySet<string>): Promise<void> } {
  return {
    queuedIds: (path, source) => queuedIds(path, source),
    enhance: (path, source, data, priorQueued) => enhanceQueuedContent(path, source, data, env, log, now, priorQueued)
  };
}
