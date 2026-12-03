import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button, Chip } from '@mui/material';
import { refOf, type Announcement, type Api, type Overview, type Source } from './api';

type Phase = 'loading' | 'login' | 'ready';
const key = (s: Source) => `${s.provider}:${s.source ?? s.projectId}`;
const message = (e: unknown) => e instanceof Error ? e.message : 'Something went wrong';

function Login({ onSubmit, error }: { onSubmit: (password: string) => void; error: string }) {
  const [password, setPassword] = useState('');
  return <main className="login"><h1>MCPatchrunner</h1><form onSubmit={(e: FormEvent) => { e.preventDefault(); onSubmit(password); }}>
    <label>Admin password<input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} /></label>
    {error && <p role="alert">{error}</p>}<Button type="submit" variant="contained">Sign in</Button></form></main>;
}
function AddForm({ api, done, fail }: { api: Api; done: () => void; fail: (m: string) => void }) {
  const [f, setF] = useState({ provider: 'github', id: '', name: '', channel: '', prereleases: false, types: 'release', loader: '', gameVersion: '' });
  const set = (patch: Partial<typeof f>) => setF({ ...f, ...patch });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const base = { displayName: f.name, channel: f.channel };
    const spec = f.provider === 'github' ? { provider: 'github', source: f.id, ...base, filters: { includePrereleases: f.prereleases } }
      : { provider: 'curseforge', projectId: f.id, ...base, filters: { types: f.types.split(',').map(t => t.trim()), ...(f.loader ? { loader: f.loader } : {}), ...(f.gameVersion ? { gameVersion: f.gameVersion } : {}) } };
    try { await api.add(spec); setF({ ...f, id: '', name: '' }); done(); } catch (error) { fail(message(error)); }
  };
  return <form className="panel" aria-label="Add source" onSubmit={submit}><h2>Add source</h2>
    <p>Existing releases are recorded as a baseline; nothing historic is posted.</p>
    <label>Provider<select value={f.provider} onChange={e => set({ provider: e.target.value })}><option value="github">GitHub</option><option value="curseforge">CurseForge</option></select></label>
    <label>{f.provider === 'github' ? 'Repository (owner/name)' : 'Project ID'}<input value={f.id} onChange={e => set({ id: e.target.value })} /></label>
    <label>Display name<input value={f.name} onChange={e => set({ name: e.target.value })} /></label>
    <label>Discord channel ID<input value={f.channel} onChange={e => set({ channel: e.target.value })} /></label>
    {f.provider === 'github' ? <label><input type="checkbox" checked={f.prereleases} onChange={e => set({ prereleases: e.target.checked })} /> Include prereleases</label>
      : <><label>Release types (release, beta, alpha)<input value={f.types} onChange={e => set({ types: e.target.value })} /></label>
        <label>Loader (optional)<input value={f.loader} onChange={e => set({ loader: e.target.value })} /></label>
        <label>Game version (optional)<input value={f.gameVersion} onChange={e => set({ gameVersion: e.target.value })} /></label></>}
    <Button type="submit" variant="contained">Add and baseline</Button></form>;
}
function Row({ source, api, done, fail }: { source: Source; api: Api; done: () => void; fail: (m: string) => void }) {
  const [mode, setMode] = useState<'view' | 'edit' | 'resume'>('view');
  const [name, setName] = useState(source.displayName), [channel, setChannel] = useState(source.channel), [catchUp, setCatchUp] = useState(false), [confirmBurst, setConfirmBurst] = useState(false);
  const ref = refOf(source), run = async (action: () => Promise<unknown>) => { try { await action(); setMode('view'); done(); } catch (error) { fail(message(error)); } };
  const c = source.announcements;
  return <li className="release"><div className="release-main"><strong>{source.displayName}</strong> <small>{source.provider} / {source.source ?? source.projectId} / channel {source.channel}</small>
    <p>queued {c.queued}, sent {c.sent}, failed {c.failed}, uncertain {c.ambiguous}</p>
    {mode === 'edit' && <form aria-label={`Edit ${source.displayName}`} onSubmit={e => { e.preventDefault(); void run(() => api.edit(ref, { displayName: name, channel })); }}>
      <label>Display name<input value={name} onChange={e => setName(e.target.value)} /></label><label>Channel ID<input value={channel} onChange={e => setChannel(e.target.value)} /></label>
      <Button type="submit" size="small">Save</Button><Button size="small" onClick={() => setMode('view')}>Cancel</Button></form>}
    {mode === 'resume' && <form aria-label={`Resume ${source.displayName}`} onSubmit={e => { e.preventDefault(); void run(() => api.resume(ref, { catchUp, confirmBurst })); }}>
      <label><input type="radio" name={`m-${key(source)}`} checked={!catchUp} onChange={() => { setCatchUp(false); setConfirmBurst(false); }} /> Skip releases missed while paused (default)</label>
      <label><input type="radio" name={`m-${key(source)}`} checked={catchUp} onChange={() => setCatchUp(true)} /> Catch up recent releases</label>
      {catchUp && <label><input type="checkbox" checked={confirmBurst} onChange={e => setConfirmBurst(e.target.checked)} /> I confirm posting more than 5 announcements</label>}
      <Button type="submit" size="small">Resume</Button><Button size="small" onClick={() => setMode('view')}>Cancel</Button></form>}</div>
    <Chip size="small" label={source.enabled ? 'Enabled' : 'Paused'} />
    {source.enabled ? <Button size="small" onClick={() => void run(() => api.pause(ref))}>Pause</Button> : <Button size="small" onClick={() => setMode('resume')}>Resume…</Button>}
    <Button size="small" onClick={() => setMode('edit')}>Edit</Button></li>;
}

function Announcements({ api, version, fail }: { api: Api; version: number; fail: (m: string) => void }) {
  const [state, setState] = useState(''), [rows, setRows] = useState<Announcement[]>([]), [confirming, setConfirming] = useState('');
  const load = useCallback(() => api.announcements(state).then(setRows, e => fail(message(e))), [api, state, fail]);
  useEffect(() => { void load(); }, [load, version]);
  const retry = async (a: Announcement) => { try { await api.retry(a.provider === 'github' ? { provider: 'github', source: a.source } : { provider: 'curseforge', projectId: a.source }, a.itemId); setConfirming(''); await load(); } catch (e) { fail(message(e)); } };
  return <section className="panel" aria-label="Announcements"><h2>Announcements</h2>
    <label>Show<select value={state} onChange={e => setState(e.target.value)}><option value="">All</option>{['queued', 'inflight', 'sent', 'ambiguous', 'failed'].map(s => <option key={s} value={s}>{s}</option>)}</select></label>
    {rows.length ? <ul className="list">{rows.map(a => { const id = `${a.provider}:${a.source}:${a.itemId}`; return <li className="release" key={id}><div className="release-main"><strong>{a.excerpt}</strong>
      <small>{a.provider} / {a.source} / channel {a.channel} / {a.published}{a.messageId ? ` / message ${a.messageId}` : ''}</small>
      {a.reason && <p>Reason: {a.reason}</p>}
      {a.needsReview && <p role="alert">Outcome unknown: the post may already exist. Check the Discord channel first; this is never retried automatically.</p>}
      {confirming === id && <p>This failed send will be queued again.<Button size="small" onClick={() => void retry(a)}>Confirm retry</Button><Button size="small" onClick={() => setConfirming('')}>Cancel</Button></p>}</div>
      <Chip size="small" label={a.state} />{a.retryable && confirming !== id && <Button size="small" onClick={() => setConfirming(id)}>Retry…</Button>}</li>; })}</ul> : <p>No announcements match.</p>}</section>;
}

export function Dashboard({ api }: { api: Api }) {
  const [version, setVersion] = useState(0), [phase, setPhase] = useState<Phase>('loading'), [data, setData] = useState<Overview | null>(null), [error, setError] = useState('');
  const fail = useCallback((m: string) => setError(m), []);
  const load = useCallback(async () => {
    try { setData(await api.overview()); setPhase('ready'); setError(''); setVersion(v => v + 1); }
    catch (e) { if ((e as { status?: number }).status === 401) { setData(null); setPhase('login'); } else setError(message(e)); }
  }, [api]);
  useEffect(() => { void api.session().then(ok => ok ? load() : setPhase('login'), e => { setError(message(e)); setPhase('login'); }); }, [api, load]);
  if (phase === 'loading') return <p>Loading…</p>;
  if (phase === 'login') return <Login error={error} onSubmit={async password => { try { await api.login(password); setError(''); await load(); } catch (e) { setError(message(e)); } }} />;
  return <div className="app"><main><header><h1>Release overview</h1><Button onClick={async () => { await api.logout().catch(() => undefined); setData(null); setPhase('login'); }}>Sign out</Button></header>
    {error && <p role="alert" className="notice">{error}</p>}
    {data && <><section aria-label="Summary" className="metrics"><article><span>Sources</span><strong>{data.sources.length}</strong></article><article><span>Needs attention</span><strong>{data.attention}</strong></article></section>
      {data.alerts.length > 0 && <section aria-label="Health alerts">{data.alerts.map(a => <p role="alert" key={`${a.sourceKey}${a.kind}`}>{a.sourceKey}: {a.kind} problem, {a.failures} failure(s) — {a.message}</p>)}</section>}
      <section className="panel" aria-label="Sources"><h2>Sources</h2>{data.sources.length ? <ul className="list">{data.sources.map(s => <Row key={key(s)} source={s} api={api} done={() => void load()} fail={fail} />)}</ul> : <p>No sources yet. Add one below.</p>}</section>
      <AddForm api={api} done={() => void load()} fail={fail} />
      <Announcements api={api} version={version} fail={fail} /><section className="panel" aria-label="Recent announcements"><h2>Recent announcements</h2>{data.recent.length ? <ul className="list">{data.recent.map(r => <li className="release" key={`${r.provider}${r.source}${r.itemId}`}><div className="release-main"><strong>{r.excerpt}</strong><small>{r.provider} / {r.source} / {r.published}</small></div><Chip size="small" label={r.state} /></li>)}</ul> : <p>No announcements yet.</p>}</section></>}</main></div>;
}
