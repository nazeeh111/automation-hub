import React, { useState } from 'react';
import Authoring from './Authoring.jsx';
import Icon from './Icon.jsx';
import Workflows from './Workflows.jsx';
import Workers from './Workers.jsx';
import { Empty, Failure, label, Loading, Status, Timestamp, useResource } from './AutomationParts.jsx';
import { automationLink, workerLink } from './routes.mjs';
import './automations.css';

const sections = {
  workflows: 'Workflows',
  authoring: 'Requests',
  workers: 'Worker runs',
  activity: 'Activity',
};
const sources = {
  n8n: 'n8n', author: 'Authoring', workers: 'Workers',
  calendar: 'Calendar', passwords: 'Passwords', system: 'Hub',
};

export async function readSchedules(api, signal) {
  const data = await api('/api/n8n/upcoming?limit=200', { signal });
  return data.entries
    .map(({ title, start }) => ({ title, start }));
}

function Activity({ api }) {
  const summary = useResource(api, '/api/summary');
  const [page, setPage] = useState([0]);
  const after = page.at(-1);
  const events = useResource(api, `/api/events?after=${after}&limit=20`);
  const total = summary.data?.counts.reduce((count, entry) => count + entry.count, 0);
  const records = events.data?.events ?? [];
  return <section className="hub-auto-section" aria-label="Activity">
    <div className="hub-section-heading">
      <div><h2>Activity ledger</h2><p>Recorded state changes from across this workspace</p></div>
      <button className="hub-button" disabled={events.loading || summary.loading} onClick={() => {
        events.refresh();
        summary.refresh();
      }}><Icon name="refresh" /> Refresh activity</button>
    </div>
    {summary.error && <Failure error={summary.error} retry={summary.refresh} />}
    {events.error && <Failure error={events.error} retry={events.refresh} />}
    {events.loading && !events.data && <Loading>Reading workspace activity…</Loading>}
    {typeof total === 'number' && <p className="hub-muted">{total} recorded {total === 1 ? 'change' : 'changes'}</p>}
    {records.length > 0 ? <ol className="hub-activity-ledger" aria-label="Recorded changes">
      {records.map(event => <li key={event.cursor}>
        <span className="hub-activity-source">{sources[event.source] ?? event.source}</span>
        <Status value={event.status} />
        <Timestamp value={event.at} />
      </li>)}
    </ol> : events.data && <Empty title="No recorded changes on this page">
      Changes will appear as workflows, worker items and workspace records change state.
    </Empty>}
    {(page.length > 1 || events.data?.more) && <div className="hub-actions hub-pagination">
      <button className="hub-button" disabled={page.length === 1 || events.loading}
        onClick={() => setPage(current => current.slice(0, -1))}>Earlier changes</button>
      <button className="hub-button" disabled={!events.data?.more || events.loading}
        onClick={() => setPage(current => [...current, events.data.nextCursor])}>Later changes</button>
    </div>}
  </section>;
}

function NeedsYou({ api }) {
  const [pages, setPages] = useState(['']);
  const after = pages.at(-1);
  const { data, error, loading, refresh } = useResource(api, `/api/workers/needs-you?limit=10${after ? `&after=${encodeURIComponent(after)}` : ''}`);
  const items = data?.items ?? [];
  return <section className="hub-needs-you" aria-labelledby="hub-needs-heading">
    <div className="hub-needs-heading">
      <div><h2 id="hub-needs-heading">Needs you</h2><p>Questions and worker results to check</p></div>
      <div className="hub-needs-tools">
        {data && <span className="hub-needs-count" aria-label={`${items.length}${data.nextCursor ? ' or more' : ''} ${pages.length > 1 ? 'on this page' : 'awaiting attention'}`}>
          {items.length}{data.nextCursor ? '+' : ''}
        </span>}
        <button className="hub-button hub-icon-button" type="button" disabled={loading}
          aria-label="Refresh items needing attention" title="Refresh items needing attention" onClick={refresh}><Icon name="refresh" /></button>
      </div>
    </div>
    {loading && !data && <Loading>Checking worker items…</Loading>}
    {error && <Failure error={error} retry={refresh} />}
    {data && (items.length > 0 ? <ul className="hub-inbox-list">{items.map(item => (
      <li key={`${item.runId}/${item.id}`}>
        <a href={workerLink(item.runId, item.id)}>
          <span><strong>{item.status === 'needs_reconciliation' ? 'Check durable receipt' : item.request?.prompt ?? label(item.status)}</strong>
            <small>{item.runId} / {item.id}</small></span>
          <Icon name="arrow" />
        </a>
      </li>
    ))}</ul> : <div className="hub-needs-empty">
      <span className="hub-inbox-line" aria-hidden="true" />
      <div><h3>{pages.length > 1 ? 'Nothing else on this page' : 'Nothing waiting for you'}</h3><p>Open worker runs to check progress or review completed items.</p>
        <a href={workerLink()}>View worker runs <Icon name="arrow" /></a>
      </div>
    </div>)}
    {(pages.length > 1 || data?.nextCursor) && <div className="hub-actions">
      <button className="hub-button" disabled={pages.length === 1 || loading}
        onClick={() => setPages(current => current.slice(0, -1))}>Previous items</button>
      <button className="hub-button" disabled={!data?.nextCursor || loading}
        onClick={() => setPages(current => [...current, data.nextCursor])}>More items</button>
    </div>}
  </section>;
}

export default function Automations({ api, route, openRoute }) {
  const view = route.get('view');
  const section = Object.hasOwn(sections, view) ? view : 'workflows';
  const workflowId = route.get('workflow');
  const inventory = useResource(api, '/api/n8n');
  return <div className="hub-auto">
    <header className="hub-auto-title">
      <div className="hub-page-intro">
        <h1>Automations</h1>
        <p>Create workflows and see what needs your attention</p>
      </div>
      <a className="hub-button hub-button-primary" href={automationLink('authoring', { new: '1' })} onClick={openRoute}>
        <Icon name="plus" /> New automation
      </a>
    </header>
    <nav className="hub-auto-tabs" aria-label="Automation views">
      {Object.entries(sections).map(([id, name]) => (
        <a key={id} href={automationLink(id === 'workflows' ? null : id)}
          aria-current={section === id ? 'page' : undefined}>{name}</a>
      ))}
    </nav>
    {section === 'workflows' && <div className={`hub-workbench${workflowId ? ' is-detail' : ''}`}>
      {!workflowId && <NeedsYou api={api} />}
      <Workflows api={api} resource={inventory} workflowId={workflowId} executionId={route.get('execution')} />
    </div>}
    {section === 'authoring' && <Authoring api={api} openNew={route.get('new') === '1'} requestId={route.get('request')} />}
    {section === 'workers' && <Workers api={api} runId={route.get('run')} itemId={route.get('item')} />}
    {section === 'activity' && <Activity api={api} />}
  </div>;
}
