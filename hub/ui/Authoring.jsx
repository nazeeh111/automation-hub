import React, { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import { Empty, Failure, Loading, Status, Timestamp, useResource } from './AutomationParts.jsx';
import { automationLink } from './routes.mjs';

function RequestForm({ busy, onSubmit, onCancel, workflowId }) {
  const input = useRef(null);
  useEffect(() => { input.current?.focus(); }, []);
  return <form className="hub-auto-form" onSubmit={event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const workflowId = fields.get('workflowId').trim();
    onSubmit({
      request: fields.get('request').trim(),
      criteria: fields.get('criteria').split(/\r?\n/).map(line => line.trim()).filter(Boolean),
      ...(workflowId && { workflowId }),
    });
  }}>
    <header className="hub-desk-heading">
      <p className="hub-record-kind"><Icon name="document" /> {workflowId ? 'Proposed revision' : 'Hub request'}</p>
      <h1>{workflowId ? 'Propose a revision' : 'New automation'}</h1>
      <p>Describe the trigger, the work, and what will prove it succeeded.</p>
    </header>
    <label>What should the workflow do?
      <textarea ref={input} name="request" required rows={3} placeholder="Describe the trigger and what should happen" />
    </label>
    <label>Acceptance criteria
      <textarea name="criteria" required rows={3} placeholder="One verifiable outcome per line" />
    </label>
    <label>Existing n8n workflow ID (optional)<input name="workflowId" type="text" defaultValue={workflowId ?? ''} /></label>
    <div className="hub-actions">
      <button className="hub-button hub-button-primary" disabled={busy}>Record request</button>
      <button className="hub-button" type="button" onClick={onCancel} disabled={busy}>Cancel</button>
    </div>
  </form>;
}

function DraftEvidence({ detail }) {
  const { draft, diff, test } = detail;
  if (!draft) return null;
  return <section className="hub-evidence" aria-label="Draft and test evidence">
    <h3>Draft revision {draft.revision}</h3>
    <p>{draft.summary}</p>
    {draft.workflow?.nodes?.length > 0 && (
      <ol className="hub-node-path" aria-label="Workflow nodes">
        {draft.workflow.nodes.map(node => <li key={node.id ?? node.name}>{node.name}</li>)}
      </ol>
    )}
    {diff && <details className="hub-disclosure">
      <summary>Review workflow changes</summary>
      {['added', 'removed', 'changed'].map(kind => (
        <section key={kind}>
          <h4>{kind[0].toUpperCase() + kind.slice(1)} ({diff[kind]?.length ?? 0})</h4>
          {diff[kind]?.length > 0 && <ul className="hub-diff">{diff[kind].map(({ path, before, after }) => (
            <li key={String(path)}>
              <code>{Array.isArray(path) ? path.join('.') : path}</code>
              {before !== undefined && <div>Before <code>{JSON.stringify(before)}</code></div>}
              {after !== undefined && <div>After <code>{JSON.stringify(after)}</code></div>}
            </li>
          ))}</ul>}
        </section>
      ))}
    </details>}
    {draft.checks?.length > 0 && <details className="hub-disclosure">
      <summary>Assertions for the native test</summary>
      <ul className="hub-checks">{draft.checks.map((check, index) => <li key={index}>
        <span>{detail.criteria[check.criterion - 1] ?? `Criterion ${check.criterion}`}</span>
        <small>{check.node} · {check.field?.join('.')}</small>
        <small>Expected <code>{JSON.stringify(check.expected)}</code></small>
      </li>)}</ul>
    </details>}
    {draft.untestedCriteria?.length > 0 && <div className="hub-run-evidence">
      <h4>Criteria to verify separately</h4>
      <ul className="hub-criteria">{draft.untestedCriteria.map(criterion => <li key={criterion.criterion}>{criterion.text}</li>)}</ul>
    </div>}
    {test && <div className="hub-run-evidence">
      <h4>Test evidence</h4>
      <div className="hub-evidence-meta"><Status value={test.passed ? 'passed' : 'failed'} />
        <Timestamp value={test.testedAt} />
      </div>
      {test.executionId && <p>Execution <code>{test.executionId}</code></p>}
      {test.method && <p>{test.method}</p>}
      {test.diagnostic && <p>{test.diagnostic}</p>}
      {test.checks?.length > 0 && <ul className="hub-checks">{test.checks.map((check, index) => (
        <li key={`${check.criterion}-${index}`}>
          <Status value={check.passed ? 'passed' : 'failed'} />
          <span>{detail.criteria[check.criterion - 1] ?? `Criterion ${check.criterion}`}</span>
          <small>{check.node} · {check.field?.join('.')}</small>
          <small>Expected <code>{JSON.stringify(check.expected) ?? '—'}</code>
            {' · '}Observed <code>{JSON.stringify(check.actual) ?? '—'}</code></small>
        </li>
      ))}</ul>}
    </div>}
  </section>;
}

function PublishedEvidence({ detail }) {
  const { publication, rollback, monitor } = detail;
  if (!publication) return null;
  return <section className="hub-evidence" aria-label="Publication evidence">
    <h3>Publication evidence</h3>
    <dl className="hub-facts">
      <div><dt>Published n8n workflow</dt><dd><code>{publication.workflowId}</code></dd></div>
      <div><dt>Published</dt><dd><Timestamp value={publication.publishedAt} /></dd></div>
      {publication.nativeVersionId && <div><dt>n8n version</dt><dd><code>{publication.nativeVersionId}</code></dd></div>}
      {publication.previousWorkflowId && <div><dt>Original workflow</dt><dd><code>{publication.previousWorkflowId}</code></dd></div>}
      {rollback && <div><dt>Rolled back</dt><dd><Timestamp value={rollback.rolledBackAt} /></dd></div>}
      {monitor && <>
        <div><dt>Last checked</dt><dd><Timestamp value={monitor.checkedAt} /></dd></div>
        <div><dt>Workflow health</dt><dd><Status value={monitor.health} /></dd></div>
      </>}
    </dl>
    {monitor?.executions?.length > 0 && <ul className="hub-compact-rows">
      {monitor.executions.map(execution => <li key={execution.id}>
        <span>Execution <code>{execution.id}</code></span>
        <Status value={execution.status} />
        <Timestamp value={execution.stoppedAt || execution.startedAt} />
      </li>)}
    </ul>}
  </section>;
}

function RequestDetail({ api, id, capabilities, back, onChanged }) {
  const route = `/api/author/${encodeURIComponent(id)}`;
  const { data, loading, error, refresh } = useResource(api, route);
  const [updated, setUpdated] = useState(null);
  const [pending, setPending] = useState('');
  const [failure, setFailure] = useState('');
  const [confirmation, setConfirmation] = useState(null);
  const [repair, setRepair] = useState(false);
  const detail = updated ?? data;
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, []);

  async function action(operation, body) {
    setFailure('');
    setPending(operation);
    try {
      const next = await api(`${route}/${operation}`, { method: 'POST', body });
      setConfirmation(null);
      setRepair(false);
      if (next.id === id) setUpdated(next);
      onChanged(next.id);
    } catch (error) {
      setFailure(error.message);
      if (error.status === 409 || ['publish', 'rollback', 'reconcile'].includes(operation)) {
        setUpdated(null);
        setConfirmation(null);
        refresh();
      }
    } finally {
      setPending('');
    }
  }

  function confirm(operation, revision, fields) {
    setRepair(false);
    setConfirmation({ operation, revision, ...fields });
  }

  const canEdit = detail && ['requested', 'drafted', 'tested', 'test_failed'].includes(detail.status);
  const canPublish = canEdit && detail.test?.passed === true && detail.test.revision === detail.draft?.revision;
  const canManage = detail?.status === 'published';
  const sibling = detail?.draft?.publicationMode === 'sibling';
  const dualRun = sibling && detail.draft.baselineActive === true;
  const strategy = dualRun ? 'dual-run-sibling' : sibling ? 'sibling' : null;
  const recovery = detail?.status === 'recovery_required' ? detail.recovery : null;
  const rebuilding = Boolean(loading || error || pending);
  const disabled = rebuilding || !capabilities?.configured;
  return <>
    <header className="hub-desk-heading">
      <p className="hub-record-kind"><Icon name="document" /> Hub request</p>
      <h1 className="hub-detail-title" tabIndex={-1} ref={heading}>{detail?.request ?? 'Automation request'}</h1>
      {detail && <div className="hub-evidence-meta"><Status value={detail.status} /><Timestamp value={detail.updatedAt} /></div>}
    </header>
    {loading && !detail && <Loading>Loading request…</Loading>}
    {error && <Failure error={error} retry={refresh} />}
    {detail && <div className="hub-detail-stack">
      <ol className="hub-stage-line" aria-label="Request lifecycle">
        <li data-complete="true">Request</li>
        <li data-complete={Boolean(detail.draft)}>Draft</li>
        <li data-complete={detail.test?.passed === true && detail.test.revision === detail.draft?.revision}>Test</li>
        <li data-complete={detail.status === 'published'}>Publication</li>
      </ol>
      <section className="hub-evidence">
        {detail.parentId && <p>Repair of request <button className="hub-button hub-button-plain" type="button"
          onClick={() => onChanged(detail.parentId)} disabled={Boolean(pending)}>{detail.parentId}</button></p>}
        {detail.criteria.length > 0 && <>
          <h3>Acceptance criteria</h3>
          <ol className="hub-criteria">{detail.criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ol>
        </>}
      </section>
      <DraftEvidence detail={detail} />
      <PublishedEvidence detail={detail} />
      {recovery && <section className="hub-evidence">
        <h3>Publication needs reconciliation</h3>
        <p>{recovery.message}</p>
        <dl className="hub-facts">
          <div><dt>Recorded action</dt><dd>{recovery.action}</dd></div>
          <div><dt>Operation ID</dt><dd><code>{recovery.operationId}</code></dd></div>
          <div><dt>Reviewed revision</dt><dd>{recovery.revision}</dd></div>
          {(recovery.workflowName || recovery.workflowId) && <div><dt>Workflow</dt><dd>{recovery.workflowName ?? recovery.workflowId}</dd></div>}
          {recovery.nativeVersionId && <div><dt>Native version</dt><dd><code>{recovery.nativeVersionId}</code></dd></div>}
          {recovery.retryUntil && <div><dt>Replay deadline</dt><dd><Timestamp value={recovery.retryUntil} /></dd></div>}
        </dl>
        {recovery.operationId && recovery.revision != null && <button className="hub-button" type="button"
          disabled={disabled || Boolean(confirmation)} onClick={() => confirm('reconcile', recovery.revision, {
            operationId: recovery.operationId, name: recovery.action,
          })}>Review reconciliation</button>}
      </section>}
      {!capabilities?.configured && <p className="hub-notice">{capabilities?.reason ?? 'An isolated n8n runtime is required for authoring actions.'}</p>}
      {failure && <Failure error={failure} />}
      {pending && <Loading>Waiting for {pending} to finish…</Loading>}
      <div className="hub-actions">
        {canEdit && <button className="hub-button" disabled={disabled || Boolean(confirmation)} onClick={() => action('draft')}>
          {detail.draft ? 'Regenerate draft' : 'Generate draft'}
        </button>}
        {canEdit && detail.draft && <button className="hub-button hub-button-primary" disabled={disabled || Boolean(confirmation)}
          onClick={() => action('test', { revision: detail.draft.revision })}>Test draft</button>}
        {canPublish && <button className="hub-button" disabled={disabled || Boolean(confirmation)}
          onClick={() => confirm('publish', detail.draft.revision, strategy ? { strategy } : undefined)}>
          {dualRun ? 'Review dual-run publication' : 'Publish revision'}
        </button>}
        {canManage && <>
          <button className="hub-button" disabled={disabled || Boolean(confirmation)} onClick={() => action('monitor')}>Check published workflow</button>
          <button className="hub-button" disabled={disabled || Boolean(confirmation)} onClick={() => setRepair(true)}>Propose repair</button>
          <button className="hub-button hub-button-danger" disabled={disabled || Boolean(confirmation)}
            onClick={() => confirm('rollback', detail.publication.revision)}>Roll back publication</button>
        </>}
      </div>
      {confirmation && <div className="hub-confirm" role="group" aria-label={`${confirmation.operation} confirmation`}>
        {confirmation.operation === 'publish' && <>
          <p>Publish tested revision <strong>{confirmation.revision}</strong> to n8n?</p>
          {confirmation.strategy === 'dual-run-sibling' && <p><strong>Both workflows will be active.</strong> Confirm only if the original and the new sibling can run alongside each other.</p>}
          {confirmation.strategy === 'sibling' && <p>Publish a new sibling. The original remains inactive and is left in place.</p>}
        </>}
        {confirmation.operation === 'rollback' && <p>Unpublish revision <strong>{confirmation.revision}</strong> of the Hub-created workflow?</p>}
        {confirmation.operation === 'reconcile' && <>
          <p>Recheck the recorded <strong>{confirmation.name}</strong> on revision <strong>{confirmation.revision}</strong>.</p>
          <p>If n8n’s state still needs verification, the Hub may resend this exact operation using its original identity. It will not start a new operation.</p>
        </>}
        <div className="hub-actions">
          <button className={`hub-button ${confirmation.operation === 'rollback' ? 'hub-button-danger' : 'hub-button-primary'}`}
            disabled={disabled} onClick={() => {
              const { operation, revision, strategy, operationId } = confirmation;
              action(operation, { revision, approved: true, ...(strategy && { strategy }), ...(operationId && { operationId }) });
            }}>
            {confirmation.operation === 'reconcile' ? 'Confirm reconciliation'
              : confirmation.operation === 'rollback' ? 'Confirm rollback'
                : confirmation.strategy === 'dual-run-sibling' ? 'Publish and keep both active' : 'Confirm publication'}
          </button>
          <button className="hub-button" disabled={Boolean(pending)} onClick={() => setConfirmation(null)}>Cancel</button>
        </div>
      </div>}
      {repair && <form className="hub-auto-form" onSubmit={event => {
        event.preventDefault();
        const request = new FormData(event.currentTarget).get('request').trim();
        action('repair', request ? { request } : {});
      }}>
        <label>Repair instructions (optional)<textarea name="request" rows={3} /></label>
        <div className="hub-actions">
          <button className="hub-button hub-button-primary" disabled={disabled}>Create repair draft</button>
          <button type="button" className="hub-button" disabled={Boolean(pending)} onClick={() => setRepair(false)}>Cancel</button>
        </div>
      </form>}
    </div>}
  </>;
}

export default function Authoring({ api, resource, openNew = false, requestId, workflowId }) {
  const { data, loading, error, refresh } = resource;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const list = () => { window.location.hash = automationLink(); };
  const select = id => { window.location.hash = automationLink('authoring', { request: id }); };
  async function create(body) {
    setFailure('');
    if (!body.request || !body.criteria.length) {
      setFailure('Describe the workflow and enter at least one acceptance criterion.');
      return;
    }
    setBusy(true);
    try {
      const detail = await api('/api/author', { method: 'POST', body });
      select(detail.id);
      refresh();
    } catch (error) {
      setFailure(error.message);
    } finally {
      setBusy(false);
    }
  }
  const openCreate = () => { setFailure(''); window.location.hash = automationLink('authoring', { new: '1' }); };
  useEffect(() => { setFailure(''); }, [openNew, requestId]);
  const requests = data?.requests ?? [];
  return <section className="hub-auto-section" aria-label="Authoring">
    {requestId ? <RequestDetail key={requestId} id={requestId} api={api} capabilities={data?.capabilities}
      onChanged={id => {
        select(id);
        refresh();
      }} /> : <>
      {!openNew && <div className="hub-section-heading">
        <div className="hub-desk-heading"><h1>Automation requests</h1><p>Draft, test and review revisions before publishing to n8n</p></div>
        {requests.length > 0 && <button className="hub-button hub-button-primary" onClick={openCreate}>
          <Icon name="plus" /> New request
        </button>}
      </div>}
      {error && <Failure error={error} retry={refresh} />}
      {failure && openNew && <Failure error={failure} />}
      {openNew ? <RequestForm key={workflowId ?? ''} workflowId={workflowId} onSubmit={create} onCancel={list} busy={busy} />
        : loading && !data ? <Loading>Loading authoring requests…</Loading>
          : requests.length > 0 ? <ul className="hub-object-list">
            {requests.map(request => <li key={request.id}>
              <button className="hub-object-button" onClick={() => select(request.id)}>
                <span className="hub-object-name">{request.request}</span>
                <Status value={request.status} /><Icon name="arrow" />
              </button>
            </li>)}
          </ul> : !error && <Empty title="No automation requests yet"
            action={<button className="hub-button hub-button-primary" onClick={openCreate}><Icon name="plus" /> New request</button>}>
              Start by describing what should happen and how you’ll know it worked.
            </Empty>}
    </>}
  </section>;
}
