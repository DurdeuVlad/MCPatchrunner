import { useState } from 'react';
import styled from '@emotion/styled';
import { Button, Chip } from '@mui/material';

const MockBadge = styled.span({ background: '#e2f2e7', border: '1px solid #cfe7d7', borderRadius: '99px', color: '#37664b', padding: '7px 12px', fontSize: '12px', fontWeight: 600 });
type View = 'all' | 'attention' | 'empty' | 'error';
const releases = [
  { project: 'HeapHammer', version: 'v1.2.1', source: 'GitHub', status: 'Delivered', note: 'Performance improvements and fixes', date: 'Today, 10:42' },
  { project: 'Gatehouse', version: 'v0.8.0', source: 'CurseForge', status: 'Pending', note: 'Compatibility update', date: 'Today, 09:18' },
  { project: 'ItemGraph', version: 'v0.1.0', source: 'GitHub', status: 'Needs review', note: 'Delivery outcome is uncertain', date: 'Yesterday' },
];
export function App({ initialView = 'all' }: { initialView?: View } = {}) {
  const [view, setView] = useState<View>(initialView);
  const shown = view === 'attention' ? releases.filter(item => item.status !== 'Delivered') : releases;
  return <div className="app"><aside className="sidebar"><div className="brand"><span className="brand-mark">M</span><span>MCPatchrunner<small>Release workspace</small></span></div><div className="nav-label">WORKSPACE</div><nav aria-label="Main navigation"><span className="nav-active" aria-current="page">Overview</span></nav><div className="side-bottom"><span className="pulse" /> Local preview<small>Simulated data only</small></div></aside>
    <main><header><div><div className="eyebrow">WORKSPACE / OVERVIEW</div><h1>Release overview</h1><p>A quiet place to keep track of what is shipping.</p></div><MockBadge><span className="pulse" /> Mock mode</MockBadge></header>
      <div className="notice"><strong>Local preview</strong><span>Everything here is simulated. Changes reset on refresh; no accounts or provider connections are active.</span></div>
      <section aria-label="Summary" className="metrics"><article><span>Tracked projects</span><strong>3</strong><small>Across your workspace</small></article><article><span>Recent releases</span><strong>3</strong><small>In this sample</small></article><article><span>Needs attention</span><strong>2</strong><small>Pending or uncertain</small></article></section>
      <section className="panel" aria-labelledby="recent-title"><div className="panel-heading"><div><div className="eyebrow">RELEASE ACTIVITY</div><h2 id="recent-title">Recent releases</h2><p>Review the latest simulated activity.</p></div><label className="filter">Show <select value={view} onChange={event => setView(event.target.value as View)}><option value="all">All releases</option><option value="attention">Needs attention</option><option value="empty">Empty example</option><option value="error">Error example</option></select></label></div>
      {view === 'empty' ? <div className="state"><strong>No releases yet</strong><p>New simulated releases will appear here.</p></div> : view === 'error' ? <div className="state" role="alert"><strong>Could not load the preview</strong><p>This is a simulated error. Select another view to continue.</p><Button variant="outlined" size="small" onClick={() => setView('all')}>Try again</Button></div> : <div className="list">{shown.map(item => <article className="release" key={item.project}><span className="project-icon">{item.project[0]}</span><div className="release-main"><div className="release-title"><strong>{item.project}</strong><span>{item.version}</span></div><p>{item.note}</p><small>{item.source} / {item.date}</small></div><Chip size="small" label={item.status} sx={{ fontWeight: 650, fontSize: 11, height: 25, backgroundColor: item.status === 'Delivered' ? '#e8f5eb' : item.status === 'Pending' ? '#faf1db' : '#fcebe6', color: item.status === 'Delivered' ? '#407654' : item.status === 'Pending' ? '#8e6c1d' : '#a05844' }} /></article>)}</div>}
      <div className="panel-footer">Showing {view === 'empty' || view === 'error' ? 0 : shown.length} simulated releases <span>Mock data / no network requests</span></div></section>
      <footer>Built for a calmer release workflow <span>Preview only / MCPatchrunner</span></footer></main></div>;
}
