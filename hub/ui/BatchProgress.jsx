import React from 'react';
import { Status, useResource } from './AutomationParts.jsx';
import { CountList, pagePath, PageButtons, useCursor } from './Workers.jsx';
import { workerLink } from './routes.mjs';

function NativeEvidence({ execution }) {
  if (!execution) return null;
  const messages = {
    mismatch: 'The native execution does not match the selected identity.',
    not_found: 'n8n did not return this execution.',
    unavailable: 'Independent n8n verification is unavailable.',
  };
  if (execution.state !== 'verified') return <p className="hub-muted">{messages[execution.state]}</p>;
  return <p className="hub-muted">
    Native execution <code>{execution.executionId}</code> verified in n8n
    {execution.versionId && <> · executed version <code>{execution.versionId}</code></>}. Worker linkage remains runtime reported.
  </p>;
}

function ScopedProgress({ api, path }) {
  const pager = useCursor();
  const { data, loading, error, refresh } = useResource(api, pagePath(path, pager.after), 10_000);
  if (!data || (!data.runs.length && !pager.after)) return null;
  return <section className="hub-evidence" aria-label="Related worker batches">
    <div className="hub-section-heading">
      <h3>Related worker batches</h3>
      <button className="hub-button" disabled={loading} onClick={refresh}>Refresh batches</button>
    </div>
    <p className="hub-muted">Runtime-reported correlation. Counts reflect the current shared batch state.</p>
    <NativeEvidence execution={data.nativeExecution} />
    {error && <p className="hub-muted" role="status">Batch refresh failed: {error}</p>}
    <CountList counts={data.counts} />
    <ul className="hub-object-list">{data.runs.map(run => <li key={run.id}>
      <a className="hub-object-button" href={workerLink(run.id)}>
        <span className="hub-object-name"><strong>{run.id}</strong><small>{run.participation.map(kind => kind === 'origin' ? 'Started batch' : 'Resumed batch').join(' · ')}</small>
          <CountList counts={run.counts} /></span>
        <Status value={run.status} />
      </a>
    </li>)}</ul>
    <PageButtons pager={pager} nextCursor={data.nextCursor} disabled={loading || Boolean(error)} />
    {data.attention.length > 0 && <>
      <h4>Items that need you</h4>
      <ul className="hub-object-list">{data.attention.map(item => <li key={item.operationId}>
        <a className="hub-object-button" href={workerLink(item.runId, item.itemId)}>
          <strong>{item.runId} / {item.itemId}</strong><Status value={item.status} />
        </a>
      </li>)}</ul>
      {data.attentionMore && <p className="hub-muted">More items are available in their worker runs.</p>}
    </>}
  </section>;
}

export default function BatchProgress({ api, workflowId, executionId, instanceId }) {
  if (!instanceId || (!workflowId && !executionId)) return null;
  const query = new URLSearchParams({ instanceId });
  if (workflowId) query.set('workflowId', workflowId);
  if (executionId) {
    query.set('executionId', executionId);
    query.set('verify', '1');
  }
  const path = `/api/workers/scoped?${query}`;
  return <ScopedProgress key={path} api={api} path={path} />;
}
