/** Minimal OpenAI Responses API provider. The API key is only an Authorization header and is redacted from every error. */
import type { ModelProvider } from '../luna.js';
import { redact } from '../health.js';
import { validPrice, type Price } from '../ai-spend.js';

export const MAX_OUTPUT_TOKENS = 1024;
type UnknownRecord = Record<string, unknown>;
export type OpenAiUsage = { model: string; inputTokens: number; outputTokens: number; costUsd: number | null };
export type OpenAiOptions = {
  apiKey: string; fetch?: typeof fetch; baseUrl?: string; timeoutMs?: number;
  prices?: Record<string, Price>; maxOutputTokens?: number; onUsage?: (usage: OpenAiUsage) => void;
};
const object = (value: unknown): UnknownRecord | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as UnknownRecord : null;
function clean(text: string, key: string): string { return redact(text.split(key).join('[redacted]')).slice(0, 180); }
function fail(message: string, key: string): Error { return new Error(clean(message, key)); }
function integer(value: unknown): value is number { return typeof value === 'number' && Number.isInteger(value) && value >= 0; }
function outputText(data: UnknownRecord): string | null {
  if (typeof data.output_text === 'string' && data.output_text.trim()) return data.output_text;
  if (!Array.isArray(data.output)) return null;
  const parts: string[] = [];
  for (const raw of data.output) {
    const item = object(raw);
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const rawPart of item.content) {
      const part = object(rawPart);
      if (part?.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
    }
  }
  return parts.length ? parts.join('') : null;
}

/** Create a Responses API ModelProvider. `/v1/responses` is used because it is OpenAI's current recommended response endpoint. */
export function createOpenAiProvider(options: OpenAiOptions): ModelProvider {
  const key = options.apiKey, fetcher = options.fetch ?? fetch, timeoutMs = options.timeoutMs ?? 30000, maxOutputTokens = options.maxOutputTokens ?? MAX_OUTPUT_TOKENS;
  if (typeof key !== 'string' || !key || /\s/.test(key) || /[\x00-\x1f\x7f]/.test(key)) throw new Error('Invalid OpenAI API key');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isInteger(maxOutputTokens) || maxOutputTokens < 16 || Object.values(options.prices ?? {}).some(price => !validPrice(price))) throw new Error('Invalid OpenAI provider options');
  let base: URL;
  try { base = new URL(options.baseUrl ?? 'https://api.openai.com'); } catch { throw new Error('Invalid OpenAI base URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('Invalid OpenAI base URL');
  const origin = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
  return {
    async complete(request, signal) {
      const effectiveTimeout = Number.isFinite(request.timeoutMs) && request.timeoutMs > 0 ? Math.min(request.timeoutMs, timeoutMs) : timeoutMs;
      const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), effectiveTimeout);
      const stop = () => controller.abort();
      if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
      const cleanup = () => { clearTimeout(timeout); signal.removeEventListener('abort', stop); };
      let response: Response;
      try {
        response = await fetcher(`${origin}/v1/responses`, {
          method: 'POST', redirect: 'error', signal: controller.signal,
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'User-Agent': 'MCPatchrunner' },
          body: JSON.stringify({ model: request.model, instructions: request.instructions, input: request.input, store: false, max_output_tokens: maxOutputTokens })
        });
      } catch (error) {
        cleanup();
        throw fail(`OpenAI request failed or timed out: ${error instanceof Error ? error.message : 'unknown error'}`, key);
      }
      let textBody: string;
      try { textBody = await response.text(); }
      catch (error) {
        cleanup();
        throw fail(`OpenAI response body failed or timed out: ${error instanceof Error ? error.message : 'unknown error'}`, key);
      }
      cleanup();
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) throw fail('OpenAI authentication or permission failed', key);
        if (response.status === 429) throw fail('OpenAI rate limit exceeded', key);
        if (response.status >= 500) throw fail('OpenAI server error', key);
        throw fail(`OpenAI request rejected with status ${response.status}`, key);
      }
      let data: UnknownRecord | null;
      try { data = object(JSON.parse(textBody)); } catch { throw fail('OpenAI returned malformed JSON', key); }
      const usage = object(data?.usage), inputTokens = usage?.input_tokens, outputTokens = usage?.output_tokens;
      if (!data || !integer(inputTokens) || !integer(outputTokens)) throw fail('OpenAI returned malformed usage data', key);
      const price = options.prices?.[request.model];
      const costUsd = price ? inputTokens / 1_000_000 * price.inputPerMTok + outputTokens / 1_000_000 * price.outputPerMTok : null;
      try { options.onUsage?.({ model: request.model, inputTokens, outputTokens, costUsd }); }
      catch { throw fail('OpenAI usage could not be recorded', key); }
      const text = outputText(data);
      if (typeof text !== 'string' || !text.trim()) throw fail('OpenAI returned malformed output text', key);
      return { text };
    }
  };
}
