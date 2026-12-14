import React from 'react';
import { Failure, Loading, Status, useResource } from './AutomationParts.jsx';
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
  return <p className="hub-muted">Native execution identity verified in n8n.</p>;
}

function ScopedProgress({ api, path }) {
  const pager = useCursor();
  const { data, loading, error, refresh } = useResource(api, pagePath(path, pager.after), 10_000);
  if (!data) return error ? <Failure error="Worker checkpoints unavailable." retry={refresh} /> :
    <Loading>Checking worker checkpoints…</Loading>;
  if (!data.runs.length && !pager.after) return error ? <Failure error="Could not refresh worker checkpoints." retry={refresh} /> :
    <p className="viz-brief-note">No linked worker checkpoints.</p>;
  return <section className="hub-evidence" aria-label="Related worker batches">
    {error && <p className="hub-muted" role="status">Batch refresh failed: {error}</p>}
    {data.attention.length > 0 && <div className="viz-blocked">
      <h2>Needs you</h2>
      <ul>{data.attention.slice(0, 3).map(item => <li key={item.operationId}>
        <a href={workerLink(item.runId, item.itemId)} aria-label={`${item.request?.prompt || 'Check durable receipt'}: ${item.runId} / ${item.itemId}`}>
          {item.request?.prompt || 'Check durable receipt'} <span aria-hidden="true">→</span></a>
      </li>)}</ul>
      {(data.attentionMore || data.attention.length > 3) && <a href="#automations?view=attention">All blocked items</a>}
    </div>}
    <div className="viz-batch-counts"><strong>Worker progress</strong><CountList counts={data.counts}/></div>
    <NativeEvidence execution={data.nativeExecution} />
    <details className="hub-disclosure"><summary>Worker batch details</summary>
    <p className="hub-muted">Runtime-reported correlation. Counts reflect the current shared batch state.</p>
    <button className="hub-button" disabled={loading} onClick={refresh}>Refresh batches</button>
    <ul className="hub-object-list">{data.runs.map(run => <li key={run.id}>
      <a className="hub-object-button" href={workerLink(run.id)}>
        <span className="hub-object-name"><strong>{run.id}</strong><small>{run.participation.map(kind => kind === 'origin' ? 'Started batch' : 'Resumed batch').join(' · ')}</small>
          <CountList counts={run.counts} /></span>
        <Status value={run.status} />
      </a>
    </li>)}</ul>
    <PageButtons pager={pager} nextCursor={data.nextCursor} disabled={loading || Boolean(error)} />
    </details>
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
