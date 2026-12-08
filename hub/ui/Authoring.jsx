import React, { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import { Empty, Failure, Loading, Status, Timestamp, useResource } from './AutomationParts.jsx';
import { automationLink } from './routes.mjs';

function RequestForm({ busy, onSubmit, onCancel }) {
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
    <h2>New automation request</h2>
    <label>What should the workflow do?
      <textarea ref={input} name="request" required rows={3} placeholder="Describe the trigger and what should happen" />
    </label>
    <label>Acceptance criteria
      <textarea name="criteria" required rows={3} placeholder="One verifiable outcome per line" />
    </label>
    <label>Existing n8n workflow ID (optional)<input name="workflowId" type="text" /></label>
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
  const [confirmation, setConfirmation] = useState('');
  const [repair, setRepair] = useState(false);
  const [revision, setRevision] = useState(null);
  const detail = updated ?? data;
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, []);

  async function action(operation, body) {
    setFailure('');
    setPending(operation);
    try {
      const next = await api(`${route}/${operation}`, { method: 'POST', body });
      setConfirmation('');
      setRepair(false);
      if (next.id === id) setUpdated(next);
      onChanged(next.id);
    } catch (error) {
      setFailure(error.message);
      if (error.status === 409) {
        setUpdated(null);
        setConfirmation('');
        refresh();
      }
    } finally {
      setPending('');
    }
  }

  function confirm(operation, value) {
    setRevision(value);
    setConfirmation(operation);
  }

  const canEdit = detail && ['requested', 'drafted', 'tested', 'test_failed'].includes(detail.status);
  const canPublish = canEdit && detail.test?.passed === true && detail.test.revision === detail.draft?.revision;
  const canManage = detail?.status === 'published';
  const sibling = detail?.draft?.publicationMode === 'sibling';
  const disabled = Boolean(pending || !capabilities?.configured);
  return <>
    <button type="button" className="hub-button hub-button-plain" onClick={back} disabled={Boolean(pending)}>
      <Icon name="back" /> Back to requests
    </button>
    <h2 className="hub-detail-title" tabIndex={-1} ref={heading}>Automation request</h2>
    {loading && !detail && <Loading>Loading request…</Loading>}
    {error && <Failure error={error} retry={refresh} />}
    {detail && <div className="hub-detail-stack">
      <section className="hub-evidence">
        <div className="hub-evidence-meta"><Status value={detail.status} /><Timestamp value={detail.updatedAt} /></div>
        <p className="hub-request-text">{detail.request}</p>
        {detail.parentId && <p>Repair of request <button className="hub-button hub-button-plain" type="button"
          onClick={() => onChanged(detail.parentId)} disabled={Boolean(pending)}>{detail.parentId}</button></p>}
        {detail.criteria.length > 0 && <>
          <h3>Acceptance criteria</h3>
          <ol className="hub-criteria">{detail.criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ol>
        </>}
      </section>
      <DraftEvidence detail={detail} />
      <PublishedEvidence detail={detail} />
      {detail.recovery && <Failure error={detail.recovery.message} retry={refresh} />}
      {!capabilities?.configured && <p className="hub-notice">{capabilities?.reason ?? 'An isolated n8n runtime is required for authoring actions.'}</p>}
      {failure && <Failure error={failure} />}
      {pending && <Loading>Waiting for {pending} to finish…</Loading>}
      <div className="hub-actions">
        {canEdit && <button className="hub-button" disabled={disabled} onClick={() => action('draft')}>
          {detail.draft ? 'Regenerate draft' : 'Generate draft'}
        </button>}
        {canEdit && detail.draft && <button className="hub-button hub-button-primary" disabled={disabled}
          onClick={() => action('test', { revision: detail.draft.revision })}>Test draft</button>}
        {canPublish && <button className="hub-button" disabled={disabled}
          onClick={() => confirm('publish', detail.draft.revision)}>Publish revision</button>}
        {canManage && <>
          <button className="hub-button" disabled={disabled} onClick={() => action('monitor')}>Check published workflow</button>
          <button className="hub-button" disabled={disabled} onClick={() => setRepair(true)}>Propose repair</button>
          <button className="hub-button hub-button-danger" disabled={disabled}
            onClick={() => confirm('rollback', detail.publication.revision)}>Roll back publication</button>
        </>}
      </div>
      {confirmation && <div className="hub-confirm" role="group" aria-label={`${confirmation} confirmation`}>
        <p>{confirmation === 'publish'
          ? <>Publish tested revision <strong>{revision}</strong> to n8n?</>
          : <>Roll back published revision <strong>{revision}</strong> in n8n?</>}</p>
        {confirmation === 'publish' && sibling && <p>This publishes a sibling workflow. The original stays in place and may also be active.</p>}
        <div className="hub-actions">
          <button className={`hub-button ${confirmation === 'rollback' ? 'hub-button-danger' : 'hub-button-primary'}`}
            disabled={disabled} onClick={() => action(confirmation, {
              revision, approved: true, ...(confirmation === 'publish' && sibling && { strategy: 'sibling' }),
            })}>
            {confirmation === 'publish' ? 'Confirm publication' : 'Confirm rollback'}
          </button>
          <button className="hub-button" disabled={Boolean(pending)} onClick={() => setConfirmation('')}>Cancel</button>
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

export default function Authoring({ api, openNew = false, requestId }) {
  const { data, loading, error, refresh } = useResource(api, '/api/author');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const list = () => { window.location.hash = automationLink('authoring'); };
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
      back={() => { list(); refresh(); }} onChanged={id => {
        select(id);
        refresh();
      }} /> : <>
      {!openNew && <div className="hub-section-heading">
        <div><h2>Automation requests</h2><p>Draft, test and review revisions before publishing to n8n</p></div>
        {requests.length > 0 && <button className="hub-button hub-button-primary" onClick={openCreate}>
          <Icon name="plus" /> New request
        </button>}
      </div>}
      {error && <Failure error={error} retry={refresh} />}
      {failure && openNew && <Failure error={failure} />}
      {openNew ? <RequestForm onSubmit={create} onCancel={list} busy={busy} />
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
