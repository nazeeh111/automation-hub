import React, { useState } from 'react';
import Icon from './Icon.jsx';
import { Empty, Failure, Loading, Status, Timestamp, useResource } from './AutomationParts.jsx';
import { Handoff, itemPath, localBrowserNotice, pagePath, PageButtons, useCursor } from './Workers.jsx';
import { automationLink, workerLink } from './routes.mjs';
import ActivityRows from './ActivityRows.jsx';

function Action({ api, item, onChanged }) {
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState('');
  const input = item.status === 'waiting_input';
  const subject = input ? item.request?.prompt || 'Answer requested' : 'Verify a pending receipt';
  const path = itemPath(item.runId, item.id);

  async function save(operation, body) {
    if (pending) return;
    if (operation === 'input' && !body.answer) {
      setFailure('Enter an answer before submitting.');
      return;
    }
    setPending(true);
    setFailure('');
    try {
      const result = await api(`${path}/${operation}`, { method: 'POST', body });
      const message = localBrowserNotice(operation, result.item) ?? (result.item.revision === body.revision ? 'Item unchanged. Review its current state.'
        : operation === 'input' ? 'Answer recorded.'
          : result.item.status === 'completed' ? 'Matching receipt found.' : 'No matching receipt was found.');
      onChanged(`${item.runId} / ${item.id}: ${message}`);
    } catch (error) {
      setFailure(error.message);
      if (error.status === 409) onChanged(`${item.runId} / ${item.id}: Action could not be recorded. The item may have changed.`);
    } finally {
      setPending(false);
    }
  }

  return <li className="hub-evidence">
    <a className="hub-object-button" href={workerLink(item.runId, item.id)}>
      <span className="hub-object-name"><strong>{subject}</strong><small>{item.worker} · <Timestamp value={item.updatedAt} compact /></small>
        <span className="hub-graph-screen-reader">{item.runId} / {item.id}</span></span>
      <Status value={item.status} /><Icon name="arrow" />
    </a>
    {!input && item.error?.message && <p className="hub-muted">{item.error.message}</p>}
    <details className="hub-disclosure"><summary>Item details</summary><p>{item.runId} / {item.id}</p></details>
    {input ? <>
      <button className="hub-button" disabled={pending} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? 'Close checkpoint' : item.request?.kind === 'browser' ? 'Review saved screen and answer' : 'Answer here'}
      </button>
      {expanded && <Handoff key={item.revision} api={api} path={path} busy={pending} save={save} />}
    </> : <button className="hub-button" disabled={pending}
      onClick={() => save('reconcile', { revision: item.revision })}>Check durable receipt</button>}
    {pending && <Loading>Saving item state…</Loading>}
    {failure && <Failure error={failure} />}
  </li>;
}

export default function NeedsYou({ api, attention, inventory, overview }) {
  const pager = useCursor();
  const page = useResource(api, pager.after ? pagePath('/api/workers/needs-you?limit=100', pager.after) : null, 5000);
  const { data, loading, error } = pager.after ? page : attention;
  function refresh() {
    attention.refresh();
    inventory.refresh();
    if (pager.after) page.refresh();
  }
  const [notice, setNotice] = useState('');
  return <section className="hub-auto-section" aria-label="Needs you">
    <div className="hub-section-heading">
      <div className="hub-desk-heading"><h1>Needs you</h1><p>Check a run, review a draft or answer a checkpoint.</p></div>
      <button className="hub-button" disabled={loading} onClick={refresh}><Icon name="refresh" /> Refresh inbox</button>
    </div>
    {notice && <p className="hub-notice" role="status">{notice}</p>}
    {loading && !data && <Loading>Loading items…</Loading>}
    {error && <Failure error={error} retry={refresh} />}
    {attention.data?.studioError && <Failure error="Studio requests could not be checked." retry={refresh} />}
    {data?.workerError && <Failure error="Worker checkpoints could not be checked." retry={refresh} />}
    {inventory.error && <Failure error="The workflow library could not be refreshed." retry={refresh} />}
    {!pager.after && !!overview.decisions.length && <ActivityRows rows={overview.decisions} />}
    {attention.data?.truncated && <p>Showing the latest 100 Studio items. <a href={automationLink('authoring')}>All requests</a></p>}
    {!error && data && !data.workerError && (data.items.length
      ? <ul className="hub-object-list">{data.items.map(item => <Action key={`${item.runId}/${item.id}`} api={api} item={item}
        onChanged={message => { setNotice(message); refresh(); }} />)}</ul>
      : pager.after ? <Empty title="No remaining items on this page">Return to earlier checkpoints.</Empty>
        : !overview.decisions.length && !data.studioError && !inventory.error && !inventory.loading &&
          <Empty title="No open reviews">{inventory.data?.observationState === 'observed' && inventory.data.coverage?.executions === 'complete'
            ? 'No failed latest runs, outstanding receipts or pending reviews.'
            : 'No decisions in the available records. Current n8n execution coverage is incomplete.'}</Empty>)}
    <PageButtons pager={pager} nextCursor={data?.nextCursor} disabled={loading || Boolean(error)} />
  </section>;
}
