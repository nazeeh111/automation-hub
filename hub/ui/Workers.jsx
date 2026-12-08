import React, { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import WorkerResult from './WorkerResult.jsx';
import { Empty, Failure, label, Loading, Status, Timestamp, useResource } from './AutomationParts.jsx';
import { workerLink } from './routes.mjs';

const runsPath = '/api/workers/runs';
const runPath = id => `${runsPath}/${encodeURIComponent(id)}`;
export const itemPath = (run, item) => `${runPath(run)}/items/${encodeURIComponent(item)}`;
export const pagePath = (path, cursor) => cursor ? `${path}${path.includes('?') ? '&' : '?'}after=${encodeURIComponent(cursor)}` : path;

export function useCursor() {
  const [history, setHistory] = useState(['']);
  return {
    after: history.at(-1),
    previous: history.length > 1 ? () => setHistory(pages => pages.slice(0, -1)) : null,
    next: cursor => setHistory(pages => [...pages, cursor]),
  };
}

export function PageButtons({ pager, nextCursor, disabled }) {
  if (!pager.previous && !nextCursor) return null;
  return <div className="hub-actions hub-pagination">
    <button className="hub-button" disabled={!pager.previous || disabled} onClick={pager.previous}>Previous page</button>
    <button className="hub-button" disabled={!nextCursor || disabled} onClick={() => pager.next(nextCursor)}>Next page</button>
  </div>;
}

export function CountList({ counts }) {
  const values = Object.entries(counts ?? {}).filter(([, count]) => count > 0);
  if (!values.length) return null;
  return <span className="hub-run-counts">
    {values.map(([status, count]) => <span key={status}>{count} {label(status).toLowerCase()}</span>)}
  </span>;
}

export function Handoff({ api, path, busy, save }) {
  const { data, error, loading, refresh } = useResource(api, `${path}/handoff`);
  if (loading && !data) return <Loading>Loading the operator checkpoint…</Loading>;
  if (error) return <Failure error={error} retry={refresh} />;
  if (!data) return null;
  const local = data.request.browserSession;
  if (local) {
    const target = { revision: data.revision, requestId: data.request.id };
    return <section className="hub-auto-form" aria-label="Local browser takeover">
      <h3>{local.reconciliation ? 'Sign in to check the site receipt'
        : local.standing ? 'Local sign-in required' : 'Local browser approval required'}</h3>
      <div className="hub-checkpoint">
        <strong>{data.request.screen?.title}</strong>
        <p>{local.origin} · {local.account}</p>
        {!local.reconciliation && <p>{data.request.screen?.text}</p>}
      </div>
      <p>Enter login details and MFA only in the dedicated Chromium window on this Mac.</p>
      <div className="hub-actions">
        <button type="button" className="hub-button" disabled={busy} onClick={() => save('takeover', target)}>Open local Chromium</button>
        <button type="button" className="hub-button hub-button-primary" disabled={busy} onClick={() => save('browser-resume', target)}>
          {local.reconciliation ? 'Finish local sign-in' : local.standing ? 'Verify sign-in and resume' : `Verify sign-in and approve ${local.action}`}
        </button>
      </div>
      <p className="hub-muted">{local.reconciliation
        ? 'After sign-in, check the durable receipt. An unconfirmed write will stay paused.'
        : local.standing ? 'The installed policy authorizes this action. n8n resumes after sign-in.'
          : 'Approval only queues this item. n8n owns the next step.'}</p>
    </section>;
  }
  return <form key={data.request.id} className="hub-auto-form" onSubmit={event => {
    event.preventDefault();
    const answer = new FormData(event.currentTarget).get('answer').trim();
    save('input', { revision: data.revision, requestId: data.request.id, answer });
  }}>
    {data.request.screen && <div className="hub-checkpoint">
      <strong>{data.request.screen.title}</strong>
      <p>{data.request.screen.text}</p>
      {data.request.screen.source && <small>{data.request.screen.source}</small>}
    </div>}
    <label>{data.request.prompt}<textarea name="answer" required rows={3} maxLength={500} disabled={busy} /></label>
    <button className="hub-button hub-button-primary" disabled={busy}>Record answer</button>
    <p className="hub-muted">Your answer queues this item for its next n8n step.</p>
  </form>;
}

export function localBrowserNotice(operation, item) {
  if (operation === 'takeover') return 'Local Chromium opened. Enter login and MFA there.';
  if (operation === 'browser-resume') {
    if (item.status === 'queued') return 'Local sign-in verified. Item approved for n8n.';
    if (item.status === 'needs_reconciliation') return 'Local sign-in verified. Check the durable receipt.';
    return 'This item has already moved past sign-in.';
  }
  if (operation === 'reconcile' && item.browserSession && item.status === 'needs_reconciliation') {
    return 'No matching site receipt is confirmed. The write remains paused.';
  }
  return null;
}

function ItemDetail({ api, runId, id, close, onChanged }) {
  const path = itemPath(runId, id);
  const { data, loading, error, refresh } = useResource(api, path, 5000);
  const [updated, setUpdated] = useState(null);
  const [pending, setPending] = useState('');
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState('');
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const item = updated && (!data || updated.revision >= data.item.revision) ? updated : data?.item;
  const title = item?.status === 'waiting_input' ? (item.request?.kind === 'browser' ? 'Review browser checkpoint' : 'Review requested input') :
    ({ needs_reconciliation: 'Verify a pending write', failed: 'Worker step failed', completed: 'Completed worker item' }[item?.status] ?? 'Worker item');

  async function save(operation, body) {
    if (pending) return;
    if (operation === 'input' && !body.answer) {
      setFailure('Enter an answer before submitting.');
      return;
    }
    setPending(operation);
    setFailure('');
    setNotice('');
    try {
      const result = await api(`${path}/${operation}`, { method: 'POST', body });
      setUpdated(result.item);
      const transferNotice = operation === 'transfer-resume' && result.item.status === 'queued'
        ? 'Transfer checkpoint verified. Resume the exact run and item in n8n.' : null;
      setNotice(transferNotice ?? localBrowserNotice(operation, result.item) ?? (result.item.revision === body.revision ? 'The item has not changed. Review its current state.'
        : operation === 'input' ? 'Answer recorded.'
          : operation === 'retry' ? 'Retry requested. n8n owns the next step.' : 'Receipt check recorded.'));
      onChanged();
    } catch (error) {
      setFailure(error.message);
      if (error.status === 409) {
        setUpdated(null);
        refresh();
      }
    } finally {
      setPending('');
    }
  }

  return <div className="hub-detail-stack">
    <div><button className="hub-button hub-button-plain" onClick={close} disabled={Boolean(pending)}><Icon name="back" /> Back to worker run</button>
      <h1 className="hub-desk-title" ref={heading} tabIndex={-1}>{title}</h1></div>
    {loading && !item && <Loading>Loading worker item…</Loading>}
    {error && <Failure error={error} retry={refresh} />}
    {failure && <Failure error={failure} />}
    {notice && <p className="hub-notice" role="status">{notice}</p>}
    {item && <>
      <section className="hub-evidence">
        <div className="hub-evidence-meta"><Status value={item.status} /><span>{item.worker}</span><Timestamp value={item.updatedAt} /></div>
        {item.error && <p className="hub-item-error">{item.error.message}</p>}
        {item.status === 'retryable' && <button className="hub-button hub-button-primary" disabled={Boolean(pending || error)}
          onClick={() => save('retry', { revision: item.revision })}>Queue retry</button>}
        {item.status === 'needs_reconciliation' && <button className="hub-button hub-button-primary" disabled={Boolean(pending || error)}
          onClick={() => save('reconcile', { revision: item.revision })}>Check durable receipt</button>}
        {item.transferHold && <button className="hub-button" disabled={Boolean(pending || error)}
          onClick={() => save('transfer-resume', { revision: item.revision })}>Verify checkpoint and queue continuation</button>}
        {pending && <Loading>Saving item state…</Loading>}
      </section>
      {(item.status === 'waiting_input' || item.browserSession) && !error
        && <Handoff key={item.revision} api={api} path={path} busy={Boolean(pending)} save={save} />}
      <WorkerResult result={item.result} />
      <details className="hub-disclosure"><summary>Worker details</summary>
        <dl className="hub-facts">
          <div><dt>Run / item</dt><dd><code>{runId} / {id}</code></dd></div>
          <div><dt>Worker</dt><dd><code>{item.worker}</code></dd></div>
          <div><dt>Attempts</dt><dd>{item.attempt}</dd></div>
          <div><dt>Revision</dt><dd>{item.revision}</dd></div>
        </dl>
      </details>
    </>}
  </div>;
}

function RunDetail({ api, id, selected, close, onChanged }) {
  const pager = useCursor();
  const path = runPath(id);
  const { data, loading, error, refresh } = useResource(api, pagePath(path, pager.after), selected ? 0 : 5_000);
  const [confirmation, setConfirmation] = useState(null);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState('');
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, [selected]);
  const { run, items, nextCursor } = data ?? {};

  async function mutate() {
    setPending(true);
    setFailure('');
    setNotice('');
    try {
      const { run: updated } = await api(`${path}/${confirmation.operation}`, {
        method: 'POST', body: { revision: confirmation.revision },
      });
      setNotice(`Run status: ${label(updated.status).toLowerCase()}.`);
      setConfirmation(null);
      refresh();
      onChanged();
    } catch (error) {
      setFailure(error.message);
      if (error.status === 409) {
        setConfirmation(null);
        refresh();
      }
    } finally {
      setPending(false);
    }
  }

  if (selected) return <ItemDetail key={selected} api={api} runId={id} id={selected}
    close={() => { window.location.hash = workerLink(id); }} onChanged={() => {
    refresh(); onChanged();
  }} />;
  return <div className="hub-detail-stack">
    <div className="hub-section-heading">
      <div><button className="hub-button hub-button-plain" onClick={close} disabled={pending}><Icon name="back" /> Back to worker runs</button>
        <h1 className="hub-desk-title" ref={heading} tabIndex={-1}>Worker run: {id}</h1></div>
      <button className="hub-button" disabled={loading || pending} onClick={refresh}><Icon name="refresh" /> Refresh run</button>
    </div>
    {loading && !run && <Loading>Loading worker run…</Loading>}
    {error && <Failure error={error} retry={refresh} />}
    {failure && <Failure error={failure} />}
    {notice && <p className="hub-notice" role="status">{notice}</p>}
    {run && <>
      <section className="hub-evidence">
        <h3>Run state</h3>
        <div className="hub-evidence-meta"><Status value={run.status} /><Timestamp value={run.updatedAt} /></div>
        <CountList counts={run.counts} />
        {run.provider && <p className="hub-muted">n8n origin (runtime reported): workflow <code>{run.provider.workflowId}</code>, execution <code>{run.provider.executionId}</code>.</p>}
        {run.status === 'active' && <button className="hub-button hub-button-danger" disabled={Boolean(confirmation || error || loading)}
          onClick={() => setConfirmation({ operation: 'cancel', revision: run.revision })}>Cancel run</button>}
        {run.status === 'canceled' && <button className="hub-button" disabled={Boolean(confirmation || error || loading)}
          onClick={() => setConfirmation({ operation: 'restart', revision: run.revision })}>Restart run</button>}
        {confirmation && <div className="hub-confirm">
          <p>{confirmation.operation === 'cancel'
            ? `Cancel remaining work in ${run.id}? Completed items are retained.`
            : `Reopen canceled work in ${run.id}? Completed items and unresolved receipts are retained.`}</p>
          <div className="hub-actions">
            <button type="button" className={`hub-button ${confirmation.operation === 'cancel' ? 'hub-button-danger' : 'hub-button-primary'}`}
              disabled={pending} onClick={mutate}>{confirmation.operation === 'cancel' ? 'Confirm cancellation' : 'Confirm restart'}</button>
            <button type="button" className="hub-button" disabled={pending} onClick={() => setConfirmation(null)}>Go back</button>
          </div>
        </div>}
      </section>
      <section className="hub-evidence">
        <h3>Worker items</h3>
        {items.length > 0 ? <ul className="hub-object-list">{items.map(item => <li key={item.id}>
          <a className="hub-object-button" href={workerLink(id, item.id)}>
            <span className="hub-object-name"><strong>{item.id}</strong><small>{item.worker}</small></span>
            <Status value={item.status} /><Icon name="arrow" />
          </a>
        </li>)}</ul> : <p className="hub-muted">No items in this page.</p>}
        <PageButtons pager={pager} nextCursor={nextCursor} disabled={Boolean(confirmation || loading)} />
      </section>
    </>}
  </div>;
}

export default function Workers({ api, runId, itemId }) {
  const pager = useCursor();
  const { data, loading, error, refresh } = useResource(api, pagePath(runsPath, pager.after), runId ? 0 : 5_000);
  const workers = useResource(api, '/api/workers/catalog');
  const runs = data?.runs ?? [];
  if (runId) return <RunDetail key={runId} api={api} id={runId} selected={itemId}
    close={() => { window.location.hash = workerLink(); }} onChanged={refresh} />;
  return <section className="hub-auto-section" aria-label="Workers">
    <div className="hub-section-heading">
      <div className="hub-desk-heading"><h1>Worker runs</h1><p>Inspect saved checkpoints and resolve items that need an operator</p></div>
      <button className="hub-button" disabled={loading} onClick={refresh}><Icon name="refresh" /> Refresh runs</button>
    </div>
    {loading && !data && <Loading>Loading worker runs…</Loading>}
    {error && <Failure error={error} retry={refresh} />}
    {data && (runs.length > 0
      ? <ul className="hub-object-list">{runs.map(run => <li key={run.id}>
        <a className="hub-object-button" href={workerLink(run.id)}>
          <span className="hub-object-name"><strong>{run.id}</strong><CountList counts={run.counts} /></span>
          <Timestamp value={run.updatedAt} /><Status value={run.status} /><Icon name="arrow" />
        </a>
      </li>)}</ul>
      : <Empty title="No worker runs yet">Start a workflow in n8n that calls a scoped worker. Its saved progress will appear here.</Empty>)}
    <PageButtons pager={pager} nextCursor={data?.nextCursor} disabled={loading} />
    {workers.error && <Failure error={workers.error} retry={workers.refresh} />}
    {workers.data?.setup && workers.data.setup !== 'ready' && <p className="hub-notice">
      {workers.data.setup === 'missing_policy' ? 'No owner-installed workers yet. Configure workers-policy.json in the Hub data directory.'
        : 'The worker policy could not be loaded. Check workers-policy.json in the Hub data directory.'}
    </p>}
    {workers.data?.workers?.length > 0 && <details className="hub-disclosure">
      <summary>Available workers ({workers.data.workers.length})</summary>
      <ul className="hub-worker-catalog">{workers.data.workers.map(worker => (
        <li key={worker.id}><strong>{worker.id}</strong><p>{worker.description}</p>
          {worker.setup && worker.setup !== 'ready' && <Status value={worker.setup} />}
        </li>
      ))}</ul>
    </details>}
  </section>;
}
