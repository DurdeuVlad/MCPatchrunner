/** Terra-role announcement writer. The model only proposes short copy; the application owns identity, links, compatibility and mentions, always re-attaches the report's
 *  warnings, validates schema, bounds and evidence references, retries once on an invalid answer, and otherwise returns the supplied basic text. Evidence references do not
 *  prove a statement is supported; human review against the source remains required. */
import { PROMPT_PREAMBLE, type EvidencePack } from './evidence.js';
import type { ModelProvider, Report } from './luna.js';

export const COPY_LIMITS = { headline: 120, summary: 300, bullet: 200, bullets: 6, warnings: 5, message: 2000, excerpt: 1500 };
export type TerraConfig = { enabled: boolean; model: string; style: string; timeoutMs?: number; overBudget?: boolean };
export type Context = { displayName: string; tag: string; links: string[]; compatibility?: string; linkLabels?: string[] };
export type Copy = { version: 1; headline: string; summary: string; bullets: { text: string; evidence: string[] }[]; warnings: string[] };
export type WriteResult = { mode: 'ai' | 'basic'; content: string; attempts: number; reason?: string };

export const TERRA_RULES = 'You write a short Discord release note for players and server owners from a verified evidence report. Return only JSON: {"version":1,"headline":string,"summary":string,"bullets":[{"text":string,"evidence":[ids]}],"warnings":[string]}. '
  + 'headline: one plain line (no period at the end) saying what this release means for the player; it is also the mod\'s line in the daily digest. summary: at most one sentence of context, or the release this one includes. '
  + 'bullets: the changes that matter most to a player, most important first, each starting with a short bold lead such as "**Fixed:** ..." or "**Shark buckets** keep ...". warnings: what a server owner or modpack must do when updating. '
  + 'Plain English, concrete numbers where the evidence has them, no em dashes, no hype. Use only the supplied report and excerpts, cite ids from the excerpts for every bullet, and never add links, mentions or claims that are not supported. You have no tools.';
const forbidden = /@everyone|@here|<[@#&!]|https?:\/\/|discord\.gg/i;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function line(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${label} must be 1–${max} characters`);
  if (forbidden.test(value) || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(value)) throw new Error(`${label} contains a link, mention or control character`);
  // House style: no em or en dashes in posts. A dash used as a pause becomes a comma.
  return value.trim().replace(/\s*[\u2013\u2014]\s*/g, ', ');
}
/** Excerpts offered to the model: only evidence the Luna report actually cited. */
export function excerpts(report: Report, pack: EvidencePack): { id: string; text: string }[] {
  const cited = new Set(report.changes.flatMap(c => c.evidence)), out: { id: string; text: string }[] = [];
  if (cited.has('notes')) out.push({ id: 'notes', text: pack.facts.notes.slice(0, COPY_LIMITS.excerpt) });
  for (const s of pack.supporting) if (cited.has(s.id)) out.push({ id: s.id, text: s.text });
  return out;
}
export function validateCopy(value: unknown, allowed: Set<string>): Copy {
  if (!isObject(value) || Object.keys(value).some(k => !['version', 'headline', 'summary', 'bullets', 'warnings'].includes(k)) || value.version !== 1 || !Array.isArray(value.bullets) || !Array.isArray(value.warnings)) throw new Error('copy has missing, unknown or malformed fields');
  if (value.bullets.length > COPY_LIMITS.bullets || value.warnings.length > COPY_LIMITS.warnings) throw new Error('copy has too many entries');
  const bullets = value.bullets.map((b, i) => {
    if (!isObject(b) || Object.keys(b).some(k => k !== 'text' && k !== 'evidence') || !Array.isArray(b.evidence) || !b.evidence.length || b.evidence.length > 6) throw new Error(`bullet ${i + 1} must cite evidence`);
    const evidence = b.evidence.map(e => { if (typeof e !== 'string' || !allowed.has(e)) throw new Error(`bullet ${i + 1} cites evidence that was not supplied`); return e; });
    return { text: line(b.text, `bullet ${i + 1}`, COPY_LIMITS.bullet), evidence: [...new Set(evidence)] };
  });
  return { version: 1, headline: line(value.headline, 'headline', COPY_LIMITS.headline), summary: line(value.summary, 'summary', COPY_LIMITS.summary), bullets, warnings: value.warnings.map((w, i) => line(w, `warning ${i + 1}`, COPY_LIMITS.summary)) };
}
/** Application-owned message layout, in the house style of the hand-written Discord notes: a bold headline, an optional sentence, bullets that start with a bold lead,
 *  a "Heads up" line for each warning, then the metadata and links that the embed turns into fields and buttons. The first line stays `Name — tag` because the embed
 *  title and the digest read it (the embed shows it as `Name: tag`). Report warnings always appear; bullets are dropped from the end if the message is too long, and
 *  null means it cannot fit. */
export function compose(copy: Copy, report: Report, ctx: Context): string | null {
  const warnings = [...new Set([...report.warnings, ...copy.warnings])];
  const meta = [...(ctx.compatibility ? [`Compatibility: ${ctx.compatibility}`] : []), ...ctx.links.map((l, i) => `${ctx.linkLabels?.[i] ?? (i === 0 ? 'Full release' : 'Also on')}: ${l}`)];
  const build = (n: number) => [`${ctx.displayName} — ${ctx.tag}`, `**${copy.headline}**`, copy.summary, ...copy.bullets.slice(0, n).map(b => `- ${b.text}`),
    ...warnings.map(w => `**Heads up:** ${w}`), ...(meta.length ? ['', ...meta] : [])].join('\n');
  for (let n = copy.bullets.length; n >= 0; n--) { const text = build(n); if (text.length <= COPY_LIMITS.message) return text; }
  return null;
}
const basic = (content: string, attempts: number, reason: string): WriteResult => ({ mode: 'basic', content, attempts, reason });

/** Canonical Terra prompt input for the validated report and cited excerpts. */
export function terraInput(report: Report, pack: EvidencePack): string {
  return `${PROMPT_PREAMBLE}\n${JSON.stringify({ report, excerpts: excerpts(report, pack) })}`;
}
export async function writeAnnouncement(report: Report, pack: EvidencePack, ctx: Context, config: TerraConfig, provider: ModelProvider, basicContent: string): Promise<WriteResult> {
  if (!config.enabled) return basic(basicContent, 0, 'AI writing is disabled');
  if (config.overBudget) return basic(basicContent, 0, 'AI budget exhausted');
  const shown = excerpts(report, pack);
  if (!report.changes.length || !shown.length) return basic(basicContent, 0, 'The report has no supported changes to write about');
  const allowed = new Set(shown.map(e => e.id)), timeoutMs = config.timeoutMs ?? 30000;
  const input = terraInput(report, pack);
  let problem = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, answer: string;
    try {
      const call = provider.complete({ model: config.model, instructions: `${TERRA_RULES}\n${config.style}${problem ? `\nYour previous answer was rejected: ${problem}. Return corrected JSON only.` : ''}`, input, timeoutMs }, controller.signal);
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs); });
      const response = await Promise.race([call, timeout]);
      answer = typeof response?.text === 'string' ? response.text : '';
    } catch (error) { return basic(basicContent, attempt, (error as Error)?.message === 'timeout' ? 'The writer timed out' : 'The writer was unavailable'); } finally { clearTimeout(timer); }
    try {
      let parsed: unknown;
      try { parsed = JSON.parse(answer.trim()); } catch { throw new Error('the answer was not valid JSON'); }
      const content = compose(validateCopy(parsed, allowed), report, ctx);
      if (content === null) throw new Error('the message would exceed the length limit');
      return { mode: 'ai', content, attempts: attempt };
    } catch (error) { problem = (error as Error).message.slice(0, 200); }
  }
  return basic(basicContent, 2, `The writer's answer was invalid twice (${problem})`);
}
