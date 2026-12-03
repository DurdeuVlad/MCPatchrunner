export type Ref = { provider: 'github'; source: string } | { provider: 'curseforge'; projectId: string };
export type Counts = { queued: number; inflight: number; sent: number; ambiguous: number; failed: number };
export type Source = { provider: 'github' | 'curseforge'; source?: string; projectId?: string; displayName: string; channel: string; enabled: boolean; filters: Record<string, unknown>; announcements: Counts };
export type Overview = {
  sources: Source[]; attention: number;
  alerts: { sourceKey: string; kind: string; failures: number; message: string }[];
  recent: { provider: string; source: string; itemId: string; state: string; published: string; excerpt: string }[];
};
export type Announcement = { provider: 'github' | 'curseforge'; source: string; itemId: string; state: string; published: string; channel: string; excerpt: string; messageId: string | null; reason: string | null; retryable: boolean; needsReview: boolean };
export class ApiError extends Error { constructor(message: string, readonly status: number) { super(message); } }
export const refOf = (s: Pick<Source, 'provider' | 'source' | 'projectId'>): Ref => s.provider === 'github' ? { provider: 'github', source: s.source! } : { provider: 'curseforge', projectId: s.projectId! };

/** Browser API client. The CSRF token lives only in memory; the session cookie is HttpOnly and managed by the browser. */
export function createApi(fetchFn: typeof fetch = (input, init) => fetch(input, init)) {
  let csrf = '';
  async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await fetchFn(path, { method, credentials: 'same-origin', headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(method !== 'GET' && csrf ? { 'x-csrf-token': csrf } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => ({})) as { error?: string };
    if (!response.ok) throw new ApiError(data.error ?? `Request failed (${response.status})`, response.status);
    return data as T;
  }
  return {
    async login(password: string) { csrf = (await call<{ csrfToken: string }>('/api/login', 'POST', { password })).csrfToken; },
    async session() { try { csrf = (await call<{ csrfToken: string }>('/api/session')).csrfToken; return true; } catch (e) { if (e instanceof ApiError && e.status === 401) return false; throw e; } },
    async logout() { await call('/api/logout', 'POST', {}); csrf = ''; },
    overview: () => call<Overview>('/api/overview'),
    announcements: async (state = '') => (await call<{ announcements: Announcement[] }>(`/api/announcements${state ? `?state=${encodeURIComponent(state)}` : ''}`)).announcements,
    retry: (ref: Ref, itemId: string) => call('/api/announcements/retry', 'POST', { ref, itemId }),
    add: (spec: unknown) => call('/api/sources', 'POST', spec),
    edit: (ref: Ref, change: { displayName?: string; channel?: string }) => call('/api/sources/edit', 'POST', { ref, change }),
    pause: (ref: Ref) => call('/api/sources/pause', 'POST', ref),
    resume: (ref: Ref, options: { catchUp?: boolean; confirmBurst?: boolean } = {}) => call('/api/sources/resume', 'POST', { ref, ...options })
  };
}
export type Api = ReturnType<typeof createApi>;
