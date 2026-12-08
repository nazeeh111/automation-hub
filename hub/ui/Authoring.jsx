import React, { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import { Empty, Failure, Loading, Status, Timestamp, useResource } from './AutomationParts.jsx';
import { authoringRecipes } from './authoring-recipes.mjs';
import { automationLink } from './routes.mjs';
import { recipeFilename, recipeWorkflowJson } from '../recipes/workflows.mjs';

const activeBuild = operation => ['queued', 'running', 'canceling'].includes(operation?.state);
const newBuild = () => ({ operationId: crypto.randomUUID() });

function RequestForm({ busy, configured, onSubmit, onCancel, workflowId }) {
  const input = useRef(null);
  const [recipeId, setRecipeId] = useState('');
  const [request, setRequest] = useState('');
  const [criteria, setCriteria] = useState('');
  const recipe = authoringRecipes.find(item => item.id === recipeId);
  const hasText = Boolean(request || criteria);
  useEffect(() => { input.current?.focus(); }, []);
  return <form className="hub-auto-form" onSubmit={event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const workflowId = fields.get('workflowId').trim();
    onSubmit({
      request: fields.get('request').trim(),
      criteria: fields.get('criteria').split(/\r?\n/).map(line => line.trim()).filter(Boolean),
      ...(workflowId && { workflowId }),
    }, event.nativeEvent.submitter?.value === 'build');
  }}>
    <header className="hub-desk-heading">
      <p className="hub-record-kind"><Icon name="document" /> {workflowId ? 'Proposed revision' : 'Hub request'}</p>
      <h1>{workflowId ? 'Propose a revision' : 'New automation'}</h1>
      <p>Describe the trigger, the work, and what will prove it succeeded.</p>
    </header>
    <label>Recipe starter (optional)
      <select value={recipeId} onChange={event => setRecipeId(event.target.value)} disabled={busy}
        aria-describedby={recipe ? 'hub-recipe-help' : undefined}>
        <option value="">Choose a starter or write your own</option>
        {authoringRecipes.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select>
    </label>
    {recipe && <>
      <div className="hub-actions">
        <button className="hub-button" type="button" disabled={busy} onClick={() => {
          setRequest(recipe.request);
          setCriteria(recipe.criteria.join('\n'));
          input.current?.focus();
        }}>{hasText ? 'Replace request and criteria' : 'Use starter'}</button>
        <a className="hub-button" download={recipeFilename(recipe.id)}
          href={`data:application/json;charset=utf-8,${encodeURIComponent(recipeWorkflowJson(recipe.id))}`}>
          Download inactive workflow
        </a>
      </div>
      <p className="hub-evidence-meta" id="hub-recipe-help">
        Edit the request before submitting, or import the separate JSON file into a new n8n draft and run its synthetic examples.
      </p>
      <details className="hub-disclosure">
        <summary>Export from the terminal</summary>
        <p>Run from the project directory:</p>
        <code className="hub-request-text">node hub/recipes/materialize.mjs {recipe.id} &gt; {recipeFilename(recipe.id)}</code>
        <p>For the installed Mac app:</p>
        <code className="hub-request-text">node "$HOME/Applications/Automation Hub Next.app/Contents/Resources/hub/recipes/materialize.mjs" {recipe.id} &gt; {recipeFilename(recipe.id)}</code>
      </details>
    </>}
    <label>What should the workflow do?
      <textarea ref={input} name="request" required maxLength={4000} rows={5} placeholder="Describe the trigger and what should happen"
        value={request} onChange={event => setRequest(event.target.value)} />
    </label>
    <label>Acceptance criteria
      <textarea name="criteria" required rows={4} placeholder="One verifiable outcome per line"
        value={criteria} onChange={event => setCriteria(event.target.value)} />
    </label>
    <label>Existing n8n workflow ID (optional)<input name="workflowId" type="text" maxLength={36}
      pattern="[A-Za-z0-9_\-]+" defaultValue={workflowId ?? ''} /></label>
    <div className="hub-actions">
      {configured && <button className="hub-button hub-button-primary" disabled={busy} value="build">Build and test</button>}
      <button className="hub-button" disabled={busy}>Record request</button>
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
    {draft.cases?.length > 0 && <details className="hub-disclosure">
      <summary>Review fixture inputs</summary>
      {draft.cases.map(({ name, input, http, stubs }) => <section key={name}>
        <h4>{name}</h4>
        <pre className="hub-item-result">{JSON.stringify({ input,
          ...(http?.length && { http }), ...(stubs?.length && { stubs }) }, null, 2)}</pre>
      </section>)}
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
      {test.cases?.length > 0 && <ul className="hub-compact-rows">{test.cases.map(item => <li key={item.name}>
        <span>{item.name}</span>
        <Status value={item.completed && item.requestsMatched ? 'passed' : 'failed'} />
        {item.executionId && <code>{item.executionId}</code>}
      </li>)}</ul>}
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
  if (!publication && !rollback) return null;
  const target = publication?.instanceId && { source: 'live', instance: publication.instanceId, workflow: publication.workflowId };
  return <section className="hub-evidence" aria-label="Publication evidence">
    <h3>{publication ? 'Publication evidence' : 'Cutover recovery'}</h3>
    <dl className="hub-facts">
      {publication && <>
      <div><dt>Published n8n workflow</dt><dd>{target
        ? <a href={automationLink(null, target)}><code>{publication.workflowId}</code></a>
        : <code>{publication.workflowId}</code>}</dd></div>
      <div><dt>Published</dt><dd><Timestamp value={publication.publishedAt} /></dd></div>
      {publication.nativeVersionId && <div><dt>Published n8n version</dt><dd>{target
        ? <a href={automationLink(null, { ...target, version: publication.nativeVersionId })}><code>{publication.nativeVersionId}</code></a>
        : <code>{publication.nativeVersionId}</code>}</dd></div>}
      {publication.operationId && <div><dt>Publish receipt</dt><dd><code>{publication.operationId}</code></dd></div>}
      {publication.previousWorkflowId && <div><dt>Original workflow</dt><dd><code>{publication.previousWorkflowId}</code></dd></div>}
      {publication.original && <div><dt>Cutover from version</dt><dd><code>{publication.original.versionId}</code></dd></div>}
      </>}
      {rollback && <div><dt>Rolled back</dt><dd><Timestamp value={rollback.rolledBackAt} /></dd></div>}
      {rollback?.operationId && <div><dt>Rollback receipt</dt><dd><code>{rollback.operationId}</code></dd></div>}
      {rollback?.restoredVersionId && <div><dt>Restored original version</dt><dd><code>{rollback.restoredVersionId}</code></dd></div>}
      {monitor && <>
        <div><dt>Last checked</dt><dd><Timestamp value={monitor.checkedAt} /></dd></div>
        <div><dt>Workflow health</dt><dd><Status value={monitor.health} /></dd></div>
        {monitor.originalState && <div><dt>Original state</dt><dd>{{
          inactive: 'Inactive and unchanged', active: 'No longer inactive', changed: 'Definition changed', missing: 'Missing',
        }[monitor.originalState]}</dd></div>}
      </>}
    </dl>
    {publication && !target && <p className="hub-evidence-meta">Links are available when the Hub observer is connected to this publication engine.</p>}
    {monitor?.executions?.length > 0 && <ul className="hub-compact-rows">
      {monitor.executions.map(execution => <li key={execution.id}>
        {target
          ? <a href={automationLink(null, { ...target, execution: execution.id })}>Execution <code>{execution.id}</code></a>
          : <span>Execution <code>{execution.id}</code></span>}
        <Status value={execution.status} />
        <Timestamp value={execution.stoppedAt || execution.startedAt} />
      </li>)}
    </ul>}
  </section>;
}

function BuildReceipts({ detail }) {
  const operation = detail.operation;
  if (!operation) return null;
  return <section className="hub-evidence" aria-label="Build receipts">
    <h3>Build and test</h3>
    <div className="hub-evidence-meta">
      <Status value={operation.state} /> <span>{operation.phase === 'test' ? 'Isolated test' : 'Draft generation'}</span>
    </div>
    {activeBuild(operation) && <p>You can leave this screen while the Hub completes the build.</p>}
    {operation.error && <Failure error={operation.error.message} />}
    <details className="hub-disclosure">
      <summary>Build receipts ({detail.buildReceipts?.length ?? 1})</summary>
      <ul className="hub-compact-rows">{[...(detail.buildReceipts ?? [operation])].reverse().map(receipt => <li key={receipt.id}>
        <Status value={receipt.state} /> <code>{receipt.id}</code>
        <Timestamp value={receipt.finishedAt ?? receipt.startedAt ?? receipt.createdAt} />
        {receipt.executionId && <small>Execution <code>{receipt.executionId}</code></small>}
      </li>)}</ul>
    </details>
  </section>;
}

function RequestDetail({ api, id, capabilities, back, onChanged }) {
  const route = `/api/author/${encodeURIComponent(id)}`;
  const { data, loading, error, refresh } = useResource(api, route);
  const [pending, setPending] = useState('');
  const [failure, setFailure] = useState('');
  const [confirmation, setConfirmation] = useState(null);
  const [repair, setRepair] = useState(false);
  const detail = data;
  const building = activeBuild(detail?.operation);
  const command = useRef(null);
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    if (!building) return;
    const poll = window.setInterval(() => {
      if (!document.hidden) refresh({ quiet: true });
    }, 1200);
    return () => window.clearInterval(poll);
  }, [building, refresh]);

  async function action(operation, body) {
    setFailure('');
    setPending(operation);
    try {
      const next = await api(`${route}/${operation}`, { method: 'POST', body });
      command.current = null;
      setConfirmation(null);
      setRepair(false);
      if (next.id === id) await refresh();
      else onChanged(next.id);
    } catch (error) {
      setFailure(error.message);
      if (error.status === 409 || ['publish', 'rollback', 'reconcile'].includes(operation)) {
        setConfirmation(null);
      }
      if (operation === 'repair' && body?.id && !error.status) {
        const accepted = await api(`/api/author/${body.id}`).catch(() => null);
        if (accepted?.parentId === id) onChanged(accepted.id);
      }
      await refresh();
    } finally {
      setPending('');
    }
  }

  function enqueue(operation, fields = {}) {
    const fingerprint = JSON.stringify([operation, fields]);
    if (command.current?.fingerprint !== fingerprint) {
      command.current = { fingerprint, body: operation === 'repair'
        ? { ...fields, id: crypto.randomUUID(), build: newBuild() } : { ...fields, ...newBuild() } };
    }
    return action(operation, command.current.body);
  }

  function confirm(operation, revision, fields) {
    setRepair(false);
    setConfirmation({ operation, revision, ...fields });
  }

  const canEdit = detail && !building && ['requested', 'drafted', 'tested', 'test_failed'].includes(detail.status);
  const retryable = ['failed', 'canceled', 'interrupted'].includes(detail?.operation?.state);
  const canPublish = canEdit && detail.test?.passed === true && detail.test.revision === detail.draft?.revision;
  const canManage = detail?.status === 'published';
  const sibling = detail?.draft?.publicationMode === 'sibling';
  const dualRun = sibling && detail.draft.baselineActive === true;
  const strategy = dualRun ? 'dual-run-sibling' : sibling ? 'sibling' : null;
  const cutover = detail?.draft?.cutover;
  const recovery = detail?.status === 'recovery_required' ? detail.recovery : null;
  const rebuilding = Boolean(loading || error || pending);
  const buildDisabled = rebuilding || !capabilities?.configured;
  const nativeDisabled = rebuilding || !capabilities?.publicationReady;
  const recoveringCutover = Boolean(recovery?.original || (canManage && detail.publication?.original));
  const cutoverDisabled = nativeDisabled || !capabilities?.cutoverReady;
  return <>
    <header className="hub-desk-heading">
      <button type="button" className="hub-button hub-button-plain" onClick={back}>All requests</button>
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
        <li data-complete={Boolean(detail.publication)}>Publication</li>
      </ol>
      <section className="hub-evidence">
        {detail.parentId && <p>Repair of request <button className="hub-button hub-button-plain" type="button"
          onClick={() => onChanged(detail.parentId)} disabled={Boolean(pending)}>{detail.parentId}</button></p>}
        {detail.criteria.length > 0 && <>
          <h3>Acceptance criteria</h3>
          <ol className="hub-criteria">{detail.criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ol>
        </>}
      </section>
      <BuildReceipts detail={detail} />
      <DraftEvidence detail={detail} />
      <PublishedEvidence detail={detail} />
      {recovery && <section className="hub-evidence">
        <h3>Publication needs reconciliation</h3>
        <p>{recovery.message}</p>
        {recovery.original && recovery.action === 'publish' && recovery.phase === 'publish' && !recovery.canRestoreOriginal &&
          <p>Reconcile the pending replacement activation before restoring the original.</p>}
        <dl className="hub-facts">
          <div><dt>Recorded action</dt><dd>{recovery.action}</dd></div>
          <div><dt>Operation ID</dt><dd><code>{recovery.operationId}</code></dd></div>
          <div><dt>Reviewed revision</dt><dd>{recovery.revision}</dd></div>
          {(recovery.workflowName || recovery.workflowId) && <div><dt>Workflow</dt><dd>{recovery.workflowName ?? recovery.workflowId}</dd></div>}
          {recovery.nativeVersionId && <div><dt>Native version</dt><dd><code>{recovery.nativeVersionId}</code></dd></div>}
          {recovery.original && <div><dt>Original version</dt><dd>{recovery.original.name} · <code>{recovery.original.versionId}</code></dd></div>}
          {recovery.retryUntil && <div><dt>Replay deadline</dt><dd><Timestamp value={recovery.retryUntil} /></dd></div>}
        </dl>
        {recovery.operationId && recovery.revision != null && <button className="hub-button" type="button"
           disabled={(recoveringCutover ? cutoverDisabled : nativeDisabled) || Boolean(confirmation)} onClick={() => confirm('reconcile', recovery.revision, {
            operationId: recovery.operationId, name: recovery.action,
           })}>Review reconciliation</button>}
        {recovery.canRestoreOriginal && <button className="hub-button" type="button"
          disabled={cutoverDisabled || Boolean(confirmation)} onClick={() => confirm('reconcile', recovery.revision, {
            operationId: recovery.operationId, restoreOriginal: true, original: recovery.original,
          })}>Review restoring original</button>}
      </section>}
      {failure && <Failure error={failure} />}
      {(recoveringCutover || (canPublish && cutover)) && !capabilities?.cutoverReady &&
        <p className="hub-evidence-meta">Cutover requires the pinned managed n8n engine with synchronous trigger teardown.</p>}
      {canPublish && dualRun && !cutover &&
        <p className="hub-evidence-meta">Cutover needs a fresh review against an original whose current and published versions match.</p>}
      {pending && <Loading>Waiting for {pending} to finish…</Loading>}
      <div className="hub-actions">
        {building && detail.operation.state !== 'canceling' && <button className="hub-button" disabled={rebuilding}
          onClick={() => action('cancel', { operationId: detail.operation.id })}>Cancel build</button>}
        {canEdit && <button className={`hub-button${canPublish ? '' : ' hub-button-primary'}`}
          disabled={buildDisabled || Boolean(confirmation)}
          onClick={() => enqueue('build', retryable ? { retryOf: detail.operation.id } : undefined)}>
          {retryable ? 'Retry build' : canPublish ? 'Rebuild and test' : 'Build and test'}
        </button>}
        {canPublish && cutover && <button className="hub-button hub-button-primary"
          disabled={cutoverDisabled || Boolean(confirmation)}
          onClick={() => confirm('publish', detail.draft.revision, { strategy: 'cutover', original: cutover })}>Review cutover</button>}
        {canPublish && <button className={`hub-button${cutover ? '' : ' hub-button-primary'}`} disabled={nativeDisabled || Boolean(confirmation)}
          onClick={() => confirm('publish', detail.draft.revision, strategy ? { strategy } : undefined)}>
          {dualRun ? 'Review dual-run publication' : 'Publish revision'}
        </button>}
        {canManage && <>
          <button className="hub-button" disabled={nativeDisabled || Boolean(confirmation)} onClick={() => action('monitor')}>Check published workflow</button>
          <button className="hub-button" disabled={buildDisabled || Boolean(confirmation)} onClick={() => setRepair(true)}>Propose repair</button>
           <button className="hub-button hub-button-danger"
            disabled={(recoveringCutover ? cutoverDisabled : nativeDisabled) || Boolean(confirmation)}
            onClick={() => confirm('rollback', detail.publication.revision, {
              original: detail.publication.original, replacementVersion: detail.publication.nativeVersionId,
            })}>{detail.publication.original ? 'Roll back cutover' : 'Roll back publication'}</button>
        </>}
      </div>
      {confirmation && <div className="hub-confirm" role="group" aria-label={`${confirmation.operation} confirmation`}>
        {confirmation.operation === 'publish' && <>
          <p>Publish tested revision <strong>{confirmation.revision}</strong> to n8n?</p>
          {confirmation.strategy === 'cutover' && <>
            <p>Pause <strong>{confirmation.original.name}</strong> at version <code>{confirmation.original.versionId}</code>, then activate the tested replacement only after n8n confirms the original is inactive.</p>
            <p>Triggers may be briefly unavailable. Executions already running can continue.</p>
          </>}
          {confirmation.strategy === 'dual-run-sibling' && <p><strong>Both workflows will be active.</strong> Confirm only if the original and the new sibling can run alongside each other.</p>}
          {confirmation.strategy === 'sibling' && <p>Publish a new sibling. The original remains inactive and is left in place.</p>}
        </>}
        {confirmation.operation === 'rollback' && (confirmation.original
          ? <p>Stop replacement version <code>{confirmation.replacementVersion}</code>, then restore <strong>{confirmation.original.name}</strong> at version <code>{confirmation.original.versionId}</code>?</p>
          : <p>Unpublish revision <strong>{confirmation.revision}</strong> of the Hub-created workflow?</p>)}
        {confirmation.operation === 'reconcile' && <>
          {confirmation.restoreOriginal
            ? <p>Stop the reviewed replacement if it is active, then restore <strong>{confirmation.original.name}</strong> at version <code>{confirmation.original.versionId}</code>?</p>
            : <>
              <p>Recheck the recorded <strong>{confirmation.name}</strong> on revision <strong>{confirmation.revision}</strong>.</p>
              <p>If n8n’s state still needs verification, the Hub may resend this exact operation using its original identity. It will not start a new operation.</p>
            </>}
        </>}
        <div className="hub-actions">
          <button className={`hub-button ${confirmation.operation === 'rollback' ? 'hub-button-danger' : 'hub-button-primary'}`}
             disabled={confirmation.original || recoveringCutover ? cutoverDisabled : nativeDisabled} onClick={() => {
              const { operation, revision, strategy, operationId, restoreOriginal } = confirmation;
              action(operation, { revision, approved: true, ...(strategy && { strategy }),
                ...(operationId && { operationId }), ...(restoreOriginal && { restoreOriginal }) });
            }}>
            {confirmation.restoreOriginal ? 'Confirm restore original'
              : confirmation.operation === 'reconcile' ? 'Confirm reconciliation'
              : confirmation.operation === 'rollback' ? 'Confirm rollback'
                : confirmation.strategy === 'cutover' ? 'Pause original and activate replacement'
                : confirmation.strategy === 'dual-run-sibling' ? 'Publish and keep both active' : 'Confirm publication'}
          </button>
          <button className="hub-button" disabled={Boolean(pending)} onClick={() => setConfirmation(null)}>Cancel</button>
        </div>
      </div>}
      {repair && <form className="hub-auto-form" onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const request = fields.get('request').trim();
        const criteria = fields.get('criteria').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        enqueue('repair', { ...(request && { request }), criteria });
      }}>
        <label>Repair instructions (optional)<textarea name="request" maxLength={4000} rows={3} /></label>
        <label>Additional acceptance criteria (optional)<textarea name="criteria" rows={2}
          placeholder="One verifiable outcome per line" /></label>
        <div className="hub-actions">
          <button className="hub-button hub-button-primary" disabled={buildDisabled}>Build and test repair</button>
          <button type="button" className="hub-button" disabled={Boolean(pending)} onClick={() => setRepair(false)}>Cancel</button>
        </div>
      </form>}
    </div>}
  </>;
}

function RequestLibrary({ api, openCreate, select }) {
  const [pages, setPages] = useState([]);
  const cursor = pages.at(-1);
  const query = new URLSearchParams({ view: 'library', ...(cursor && { cursor }) });
  const { data, loading, error, refresh } = useResource(api, `/api/author?${query}`, 3000);
  const requests = data?.requests ?? [];
  return <>
    <div className="hub-section-heading">
      <div className="hub-desk-heading"><h1>Automation requests</h1><p>Draft, test and review revisions before publishing to n8n.</p></div>
      <button className="hub-button hub-button-primary" onClick={openCreate}><Icon name="plus" /> New request</button>
    </div>
    {error && <Failure error={error} retry={refresh} />}
    {loading && !data ? <Loading>Loading authoring requests…</Loading>
      : requests.length > 0 ? <ul className="hub-object-list">
        {requests.map(request => <li key={request.id}>
          <button className="hub-object-button" onClick={() => select(request.id)}>
            <span className="hub-object-name">{request.title ?? request.request}</span>
            <Status value={activeBuild(request.operation) ? request.operation.state : request.status} /><Icon name="arrow" />
          </button>
        </li>)}
      </ul> : !error && <Empty title="No automation requests yet">
        Start by describing what should happen and how you’ll know it worked.
      </Empty>}
    {(pages.length > 0 || data?.nextCursor) && <div className="hub-actions">
      <button type="button" className="hub-button" disabled={!pages.length || loading}
        onClick={() => setPages(pages.slice(0, -1))}>Previous requests</button>
      <button type="button" className="hub-button" disabled={!data?.nextCursor || loading}
        onClick={() => setPages([...pages, data.nextCursor])}>More requests</button>
    </div>}
  </>;
}

export default function Authoring({ api, openNew = false, requestId, workflowId }) {
  const { data, loading, error, refresh } = useResource(api, '/api/author?view=capabilities');
  const capabilities = data?.capabilities;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const command = useRef(null);
  const list = () => { window.location.hash = automationLink('authoring'); };
  const select = id => { window.location.hash = automationLink('authoring', { request: id }); };
  async function create(body, build) {
    setFailure('');
    if (!body.request || !body.criteria.length) {
      setFailure('Describe the workflow and enter at least one acceptance criterion.');
      return;
    }
    const fingerprint = JSON.stringify([body, build]);
    if (command.current?.fingerprint !== fingerprint) {
      command.current = { fingerprint, body: { ...body, id: crypto.randomUUID(), ...(build && { build: newBuild() }) } };
    }
    const input = command.current.body;
    setBusy(true);
    try {
      const detail = await api('/api/author', { method: 'POST', body: input });
      command.current = null;
      select(detail.id);
    } catch (error) {
      const accepted = !error.status && await api(`/api/author/${input.id}`).catch(() => null);
      if (accepted?.id && (!build || accepted.operation?.id === input.build.operationId)) {
        command.current = null;
        select(accepted.id);
      } else setFailure(error.message);
    } finally {
      setBusy(false);
    }
  }
  const openCreate = () => { setFailure(''); window.location.hash = automationLink('authoring', { new: '1' }); };
  return <section className="hub-auto hub-auto-section" aria-label="Authoring">
    {requestId ? <RequestDetail key={requestId} id={requestId} api={api} capabilities={capabilities} back={list}
      onChanged={select} /> : openNew ? <>
      <RequestForm key={workflowId ?? ''} workflowId={workflowId} onSubmit={create}
        onCancel={list} busy={busy} configured={capabilities?.configured} />
      {failure && <Failure error={failure} />}
    </> : <RequestLibrary api={api} openCreate={openCreate} select={select} />}
    {(openNew || requestId) && loading && <Loading>Checking authoring runtimes…</Loading>}
    {(openNew || requestId) && !loading && !capabilities?.configured && capabilities?.reason &&
      <div className="hub-notice">{capabilities.reason}{' '}
        <button type="button" className="hub-button" onClick={refresh}>Check runtimes again</button>
      </div>}
    {error && <Failure error={error} retry={refresh} />}
  </section>;
}
