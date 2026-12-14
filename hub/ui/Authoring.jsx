import React, { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import CriterionPicker from './CriterionPicker.jsx';
import CriterionEvidence from './CriterionEvidence.jsx';
import { Empty, Failure, Loading, Status, Timestamp, useResource } from './AutomationParts.jsx';
import { authoringRecipes } from './authoring-recipes.mjs';
import { automationLink } from './routes.mjs';
import { recipeFilename, recipeWorkflowJson } from '../recipes/workflows.mjs';
import { codexProposal, desktopChat, sameAssignment, pendingAssignment, reserveAssignment, releaseReservation, confirmAssignment } from './codex-brief.mjs';

const activeBuild = operation => ['queued', 'running', 'canceling'].includes(operation?.state);
const newBuild = () => ({ operationId: crypto.randomUUID() });

const desktopRoute = '/api/author/codex-handoff';

function CodexHandoff({ api, target, request, criteria, workflowId, baseVersion, sourceInstance, busy, onSubmit }) {
  const [open, setOpen] = useState(false);
  const enrollment = useResource(api, open ? desktopRoute : null);
  const [pending, setPending] = useState(() => {
    try { return pendingAssignment(window.localStorage, target); } catch { return null; }
  });
  const [fresh] = useState(() => crypto.randomUUID());
  const [error, setError] = useState('');
  const id = pending || fresh;
  const proposal = codexProposal({ target, id, request, criteria, workflowId, baseVersion });
  const ready = enrollment.data?.enrolled && !enrollment.error && !enrollment.loading;
  async function share() {
    setError('');
    try {
      setPending(reserveAssignment(window.localStorage, target, id));
    } catch {
      setError('Could not protect this save across reloads. Check pending requests in Studio before trying again.');
      return;
    }
    const result = await onSubmit({ ...proposal, expectedEnrollment: enrollment.data.revision,
      ...(workflowId && { instanceId: sourceInstance }) }, false, true);
    if (result === 'codex_access_changed') {
      // A previous lost reply still needs to be reconciled, even if this retry was rejected.
      if (!pending) {
        try {
          if (releaseReservation(window.localStorage, target, id)) setPending(null);
        } catch { setError('Check the pending request in Studio before retrying.'); }
      }
      await enrollment.refresh();
    }
  }
  return <>
    {pending && !busy && <p className="hub-notice" role="status">A Codex save is unconfirmed.{' '}
      <a href={automationLink('authoring', { request: pending })}>Check request {pending}</a> before retrying.
      Save for Codex will reuse this ID.</p>}
    <details className="hub-disclosure" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>Use your Codex Desktop account</summary>
      <p>Share the brief with the Codex author on this {target} Hub. Keep credentials and private payloads out of the brief.</p>
      {enrollment.loading && <p role="status">Checking the Codex author…</p>}
      {enrollment.error && <Failure error={enrollment.error} retry={enrollment.refresh}/>}
      {open && !enrollment.error && enrollment.data?.enrolled === false &&
        <p>{enrollment.data.needsIdentity ? 'Review the older Codex enrollment before sharing a new brief. Existing requests are preserved.' :
          'Enroll the Codex author on this Hub before sharing a request.'}</p>}
      {ready && <>
        {workflowId && (!baseVersion || !sourceInstance) ?
          <p>Open the workflow and choose Propose a revision to share its current version.</p> :
          !proposal ? <p>Enter a brief and at least one acceptance criterion to share this request.</p> :
            <>
              <p>Save here, then review the prompt in Codex. You choose when to send it.</p>
              <button className="hub-button" type="button" disabled={busy} onClick={share}>Save for Codex</button>
              {error && <p role="alert">{error}</p>}
            </>}
      </>}
    </details>
  </>;
}

function DesktopRequest({ target, id, refresh, busy }) {
  const chat = desktopChat(target, id);
  if (!chat) return null;
  return <section className="hub-evidence" aria-label="Codex Desktop">
    <h3>Continue in Codex Desktop</h3>
    <p>Select this {target} Hub’s workspace in Codex. Review and send the prompt once, then return here to check the draft and tests.</p>
    <div className="hub-actions">
      <a className="hub-button hub-button-primary" href={chat.href} target="_blank" rel="noreferrer">Open in Codex Desktop</a>
      <button type="button" className="hub-button" disabled={busy} onClick={() => refresh()}>Refresh progress</button>
    </div>
    <details className="hub-disclosure"><summary>Use an existing chat</summary>
      <label>Message for Codex<textarea readOnly rows={4} value={chat.prompt} onFocus={e => e.target.select()}/></label>
    </details>
  </section>;
}

function RequestForm({ desktopApi, busy, capabilities, runtimeNotice, onSubmit, onCancel, workflowId, sourceInstance, baseVersion, brief, codexTarget }) {
  const input = useRef(null);
  const [recipeId, setRecipeId] = useState('');
  const [request, setRequest] = useState(brief?.request ?? '');
  const [criteria, setCriteria] = useState(brief?.criteria.join('\n') ?? '');
  const [targetId, setTargetId] = useState(workflowId ?? '');
  const localBuild = capabilities?.localDraftReady && !targetId.trim();
  const canBuild = capabilities?.configured || localBuild;
  const recipe = authoringRecipes.find(item => item.id === recipeId);
  const hasText = Boolean(request || criteria);
  const lines = criteria.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const criteriaError = lines.length > 12 ? 'Use at most 12 criteria.' :
    lines.some(line => line.length > 600) ? 'Keep each criterion within 600 characters.' : '';
  useEffect(() => { input.current?.focus(); }, []);
  return <form className="hub-auto-form" onSubmit={event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const workflowId = fields.get('workflowId').trim();
    const build = event.nativeEvent.submitter?.value === 'build';
    if (build && !canBuild) return;
    onSubmit({
      request: fields.get('request').trim(),
      criteria: fields.get('criteria').split(/\r?\n/).map(line => line.trim()).filter(Boolean),
      ...(workflowId && { workflowId }),
      ...(workflowId && sourceInstance && { observedWorkflow: { instanceId: sourceInstance, versionId: baseVersion } }),
    }, build);
  }}>
    <header className="hub-desk-heading">
      <h1>{workflowId ? 'Propose a revision' : 'New automation'}</h1>
    </header>
    <label>What should the workflow do?
      <textarea ref={input} name="request" required maxLength={4000} rows={5} placeholder="Trigger, inputs and intended result"
        value={request} onChange={event => setRequest(event.target.value)} />
    </label>
    <label>Acceptance criteria (optional)
      <textarea name="criteria" rows={3} placeholder="One outcome per line, or leave blank for Codex to propose criteria"
        aria-invalid={Boolean(criteriaError)} aria-describedby={criteriaError ? 'criteria-error' : undefined}
        value={criteria} onChange={event => setCriteria(event.target.value)} />
    </label>
    {criteriaError && <p role="alert" id="criteria-error">{criteriaError}</p>}
    <CriterionPicker criteria={criteria} onChange={setCriteria} disabled={busy}/>
    <details className="hub-disclosure"><summary>Use a workflow recipe</summary>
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
    </details>
    {workflowId && sourceInstance && baseVersion && <a className="hub-button hub-button-plain"
      href={automationLink(null,{workflow:workflowId,instance:sourceInstance,version:baseVersion})}>
      Inspect selected version <Icon name="arrow" /></a>}
    <details className="hub-disclosure"><summary>{workflowId ? 'Revision target' : 'Target a workflow by ID'}</summary>
      <label>Existing n8n workflow ID (optional)<input name="workflowId" type="text" maxLength={36}
        pattern="[A-Za-z0-9_\-]+" value={targetId} onChange={event => setTargetId(event.target.value)}
        readOnly={Boolean(sourceInstance && workflowId)} /></label>
      <small>{sourceInstance && baseVersion ? `Selected version: ${baseVersion}` : 'Use an ID from the Studio publication engine.'}</small>
    </details>
    {codexTarget && <CodexHandoff key={codexTarget} api={desktopApi} busy={busy} onSubmit={onSubmit}
      sourceInstance={sourceInstance} target={codexTarget} request={request} criteria={lines}
      workflowId={targetId.trim()} baseVersion={baseVersion}/>}
    {canBuild && <p className="hub-evidence-meta">Build and test uses the Hub host’s Codex login. Keep secrets and live payloads out of your request.</p>}
    {!canBuild && runtimeNotice}
    {localBuild && <p className="hub-evidence-meta">Build and test uses local fixtures. To publish later, set up a publication engine, then bind and retest the draft.</p>}
    <div className="hub-actions">
      {canBuild && <button className="hub-button hub-button-primary" disabled={busy || Boolean(criteriaError)} value="build">Build and test</button>}
      <button className="hub-button" disabled={busy || Boolean(criteriaError)}>Record request</button>
      <button className="hub-button" type="button" onClick={onCancel} disabled={busy}>Cancel</button>
    </div>
  </form>;
}

function ReusedBrief({ api, id, ...form }) {
  const { data, error, refresh } = useResource(api, `/api/author/${encodeURIComponent(id)}?view=brief`);
  if (error) return <Failure error={error} retry={refresh} />;
  if (!data) return <Loading>Loading saved brief…</Loading>;
  return <RequestForm {...form} brief={data} />;
}

function DraftEvidence({ detail }) {
  const { draft, diff, test, evidenceRetest } = detail;
  if (!draft) return null;
  const currentTest = draft.revision != null && test?.revision === draft.revision ? test : null;
  return <section className="hub-evidence" aria-label="Draft and test evidence">
    <h3>Draft revision {draft.revision}</h3>
    <p>{draft.summary}</p>
    {draft.sourceReview && <div className="hub-notice">
      <strong>Source configuration withheld from Codex</strong>
      <p>Isolated tests cover this draft only. They do not verify that withheld behavior was preserved. Review the workflow changes and inspect the source in the native n8n editor before approving a replacement.</p>
      <ul>
        {draft.sourceReview.nodes.map(({ node, fields }) => <li key={node}>{node} (source order): {fields.join(', ')}</li>)}
        {draft.sourceReview.workflow.map(field => <li key={field}>{field}</li>)}
      </ul>
      {detail.sourceEditorUrl && <a href={detail.sourceEditorUrl} target="_blank" rel="noreferrer">Open source workflow in n8n</a>}
    </div>}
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
    <CriterionEvidence criteria={detail.criteria} codexCriteriaCount={detail.codexCriteriaCount} draft={draft} test={currentTest} />
    {draft.cases?.length > 0 && <details className="hub-disclosure">
      <summary>Review fixture inputs</summary>
      {draft.cases.map(({ name, input, http, httpOrder, stubs }) => <section key={name}>
        <h4>{name}</h4>
        <pre className="hub-item-result">{JSON.stringify({ input,
          ...(http?.length && { http }), ...(httpOrder && { httpOrder }), ...(stubs?.length && { stubs }) }, null, 2)}</pre>
      </section>)}
    </details>}
    {test && !currentTest && <p className="hub-evidence-meta">The recorded test is for a different revision.</p>}
    {currentTest && <div className="hub-run-evidence">
      <h4>Test evidence</h4>
      <div className="hub-evidence-meta"><Status value={evidenceRetest ? 'untested' : currentTest.passed ? 'passed' : 'failed'}>
        {evidenceRetest ? `${evidenceRetest === 'http' ? 'HTTP request' : 'Invocation'} evidence needs a retest`
          : currentTest.passed ? 'Isolated run passed' : 'Isolated run failed'}
      </Status>
        <Timestamp value={currentTest.testedAt} />
      </div>
      {currentTest.executionId && <p>Execution <code>{currentTest.executionId}</code></p>}
      {currentTest.method && <p>{currentTest.method}</p>}
      {currentTest.diagnostic && <p>{currentTest.diagnostic}</p>}
      {currentTest.cases?.length > 0 && <ul className="hub-compact-rows">{currentTest.cases.map(item => <li key={item.name}>
        <span>{item.name}</span>
        <Status value={evidenceRetest ? 'untested' : item.completed && item.requestsMatched &&
          item.invocationsMatched !== false && item.waitsMatched !== false ? 'passed' : 'failed'} />
        {item.waits?.length > 0 && <span className="hub-evidence-meta">
          {item.waits.map(({ node, elapsedMs }) => `${node}: ${elapsedMs === undefined ? 'unrecorded' : `${elapsedMs} ms`}`).join(' · ')}
        </span>}
        {item.executionId && <code>{item.executionId}</code>}
      </li>)}</ul>}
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

function RequestDetail({ api, id, codexTarget, capabilities, back, onChanged }) {
  const route = `/api/author/${encodeURIComponent(id)}`;
  const { data, loading, error, refresh } = useResource(api, route, request => activeBuild(request?.operation) || request?.diagnostic ? 1200 : 0);
  const [pending, setPending] = useState('');
  const [failure, setFailure] = useState('');
  const [confirmation, setConfirmation] = useState(null);
  const [repair, setRepair] = useState(false);
  const detail = data;
  const building = activeBuild(detail?.operation);
  const desktop = detail?.provider === 'codex' && detail.assignedBy === 'operator' && codexTarget;
  useEffect(() => {
    if (!desktop) return;
    try { confirmAssignment(window.localStorage, codexTarget, detail); } catch { /* Keep the studio receipt accessible. */ }
    const read = () => refresh({ quiet: true });
    window.addEventListener('focus', read);
    return () => window.removeEventListener('focus', read);
  }, [desktop, detail?.id, refresh]);
  const command = useRef(null);
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, []);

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
      if (error.status === 409 || ['stage', 'publish', 'rollback', 'reconcile'].includes(operation)) {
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

  const canEdit = detail && !building && !detail.diagnostic && ['requested', 'drafted', 'tested', 'test_failed'].includes(detail.status);
  const retryable = ['failed', 'canceled', 'interrupted'].includes(detail?.operation?.state);
  const evidenceRetest = detail?.evidenceRetest;
  const testedDraft = canEdit && !evidenceRetest && detail.test?.passed === true && detail.test.revision === detail.draft?.revision;
  const localDraft = detail?.draft?.publicationBound === false;
  const testedForPublication = testedDraft && !localDraft;
  const credentialReadiness = detail?.credentialReadiness;
  const staged = credentialReadiness?.stage;
  const binding = credentialReadiness?.reviews.at(-1);
  const credentialReady = !credentialReadiness ||
    (Boolean(binding) && !credentialReadiness.held.length && capabilities?.credentialBindingReady);
  const canPublish = testedForPublication && credentialReady;
  const bindingApproval = binding && { bindingRevision: binding.revision, workflowId: binding.workflowId,
    nativeVersionId: binding.nativeVersionId };
  const canManage = detail?.status === 'published';
  const sibling = detail?.draft?.publicationMode === 'sibling';
  const dualRun = sibling && detail.draft.baselineActive === true;
  const strategy = dualRun ? 'dual-run-sibling' : sibling ? 'sibling' : null;
  const cutover = detail?.draft?.cutover;
  const recovery = detail?.status === 'recovery_required' ? detail.recovery : null;
  const rebuilding = Boolean(loading || error || pending || detail?.diagnostic);
  const buildDisabled = rebuilding || !capabilities?.configured;
  const canBuildLocally = localDraft ? capabilities?.studioReady :
    !detail?.draft && !detail?.workflowId && !detail?.parentId && capabilities?.localDraftReady;
  const nativeDisabled = rebuilding || !capabilities?.publicationReady;
  const recoveringCutover = Boolean(recovery?.original || (canManage && detail.publication?.original));
  const cutoverDisabled = nativeDisabled || !capabilities?.cutoverReady;
  const firstLine = detail?.request?.split('\n', 1)[0] ?? '';
  const title = detail?.draft?.workflow?.name || (firstLine.length > 100 ? `${firstLine.slice(0, 97)}…` : firstLine);
  return <>
    <header className="hub-desk-heading">
      <button type="button" className="hub-button hub-button-plain" onClick={back}>All requests</button>
      <h1 className="hub-detail-title" tabIndex={-1} ref={heading}>{title || 'Automation request'}</h1>
      {detail && <div className="hub-evidence-meta"><Status value={detail.status} /><Timestamp value={detail.updatedAt} />
        {detail.provider && <span>{detail.assignedBy === 'operator' ? 'Shared with' : 'Submitted by'} {detail.provider}</span>}
        <a href={automationLink('authoring',{new:'1',from:id})}>Reuse brief</a></div>}
      {detail && title !== detail.request && <details className="hub-disclosure"><summary>Original request</summary>
        <p className="hub-request-text">{detail.request}</p></details>}
    </header>
    {loading && !detail && <Loading>Loading request…</Loading>}
    {error && <Failure error={error} retry={refresh} />}
    {detail && <div className="hub-detail-stack">
      <ol className="hub-stage-line" aria-label="Request lifecycle">
        <li data-complete="true">Request</li>
        <li data-complete={Boolean(detail.draft)}>Draft</li>
        <li data-complete={!evidenceRetest && detail.test?.passed === true && detail.test.revision === detail.draft?.revision}>Test</li>
        <li data-complete={Boolean(detail.publication)}>Publication</li>
      </ol>
      {(detail.parentId || (!detail.draft && detail.criteria.length > 0)) && <section className="hub-evidence">
        {detail.parentId && <p>Repair of request <button className="hub-button hub-button-plain" type="button"
          onClick={() => onChanged(detail.parentId)} disabled={Boolean(pending)}>{detail.parentId}</button></p>}
        {!detail.draft && detail.criteria.length > 0 && <>
          <h3>Acceptance criteria</h3>
          <ol className="hub-criteria">{detail.criteria.map((criterion, index) => <li key={index}>{index < detail.codexCriteriaCount && <small>AI-proposed · </small>}{criterion}</li>)}</ol>
        </>}
      </section>}
      {detail.diagnostic && <p role="status">{detail.diagnostic === 'test' ? 'Testing the current draft…' : 'Preparing the draft…'}</p>}
      {desktop && canEdit && !staged && !recovery && !testedDraft && !error &&
        (detail.assignmentActive ?
          <DesktopRequest target={codexTarget} id={detail.id} refresh={refresh} busy={rebuilding}/> :
          <p className="hub-notice">Codex access changed. Review the enrollment and workflow grant before continuing.</p>)}
      <BuildReceipts detail={detail} />
      <DraftEvidence detail={detail} />
      {localDraft && <p className="hub-notice">
        This draft has no publication target. Bind it to the verified engine and rerun the isolated tests before approving publication.
      </p>}
      <PublishedEvidence detail={detail} />
      {credentialReadiness && <section className="hub-evidence">
        <h3>Credential readiness</h3>
        {credentialReadiness.requirements.length > 0 && <ul className="hub-compact-rows">
          {credentialReadiness.requirements.map(item => <li key={item.nodeId}>
            <strong>{item.node}</strong> <code>{item.type}</code>
          </li>)}
        </ul>}
        {credentialReadiness.held.length > 0 && <>
          <p>Publication is held because Studio cannot verify every credential dependency.</p>
          <ul className="hub-compact-rows">{credentialReadiness.held.map(item => <li key={item.node}>
            <strong>{item.node}</strong> {item.reason}
          </li>)}</ul>
        </>}
        {!detail.publication && !credentialReadiness.held.length && <>
          <p>{staged
            ? 'Open the staged workflow in n8n. Use each listed node’s credential picker and save. Leave the workflow inactive and keep the reviewed definition intact.'
            : 'Stage the passing draft as an inactive workflow before selecting credentials in n8n.'}</p>
          {capabilities?.publicationReady && !capabilities.credentialBindingReady &&
            <p>The Studio publication key needs credential metadata read access.</p>}
        </>}
        {staged && <dl className="hub-facts">
          <div><dt>Staged workflow</dt><dd>{credentialReadiness.editorUrl
            ? <a href={credentialReadiness.editorUrl} target="_blank" rel="noreferrer">Open {staged.workflowId} in n8n</a>
            : <code>{staged.workflowId}</code>}</dd></div>
          <div><dt>Unbound native version</dt><dd><code>{staged.nativeVersionId}</code></dd></div>
          <div><dt>Stage receipt</dt><dd><code>{staged.operationId}</code></dd></div>
          {binding && <div><dt>Verified native version</dt><dd><code>{binding.nativeVersionId}</code> · <Timestamp value={binding.verifiedAt} /></dd></div>}
        </dl>}
        {binding && <p>Studio checked the saved references and the binding-only definition change. The isolated test used fixtures for the requests.</p>}
        {credentialReadiness.reviews.length > 1 && <details>
          <summary>Binding review history</summary>
          <ul className="hub-compact-rows">{credentialReadiness.reviews.map(review => <li key={review.revision}>
            <code>{review.nativeVersionId}</code> <Timestamp value={review.verifiedAt} />
          </li>)}</ul>
        </details>}
        {testedForPublication && !credentialReadiness.held.length && <div className="hub-actions">
          {staged ? <button className="hub-button" type="button"
            disabled={nativeDisabled || !capabilities?.credentialBindingReady || Boolean(confirmation)}
            onClick={() => action('verify-bindings', { revision: detail.draft.revision, workflowId: staged.workflowId })}>Verify saved bindings</button>
            : <button className="hub-button hub-button-primary" type="button"
              disabled={nativeDisabled || !capabilities?.credentialBindingReady || Boolean(confirmation)}
              onClick={() => confirm('stage', detail.draft.revision)}>Review inactive staging</button>}
        </div>}
      </section>}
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
        <div className="hub-evidence-meta">
          <p>Studio cutover requires synchronous trigger teardown.</p>
          {canPublish && cutover && detail.sourceEditorUrl && <p>
            <a href={detail.sourceEditorUrl} target="_blank" rel="noreferrer">Edit the original workflow in n8n</a>.
            {' '}Check the current version against <code>{cutover.versionId}</code>, then apply the reviewed change,
            test it and publish the updated version in n8n. This keeps workflow ID <code>{detail.workflowId}</code>.
          </p>}
        </div>}
      {canPublish && dualRun && !cutover &&
        <p className="hub-evidence-meta">Cutover needs a fresh review against an original whose current and published versions match.</p>}
      {pending && <Loading>Waiting for {pending} to finish…</Loading>}
      <div className="hub-actions">
        {building && detail.operation.state !== 'canceling' && <button className="hub-button" disabled={rebuilding}
          onClick={() => action('cancel', { operationId: detail.operation.id })}>Cancel build</button>}
        {!building && ((canEdit && (evidenceRetest || (staged && !testedDraft))) || recovery?.canRetest) &&
          <button className="hub-button" disabled={buildDisabled || Boolean(confirmation)}
            onClick={() => action('test', { revision: detail.draft.revision })}>Retest reviewed draft</button>}
        {canEdit && !staged && !detail.provider && <button className={`hub-button${testedDraft ? '' : ' hub-button-primary'}`}
           disabled={rebuilding || (!capabilities?.configured && !canBuildLocally) || Boolean(confirmation)}
          onClick={() => enqueue('build', retryable ? { retryOf: detail.operation.id } : undefined)}>
           {retryable ? 'Retry build' : testedDraft ? 'Rebuild and test' : 'Build and test'}
         </button>}
        {canEdit && detail.provider && detail.draft && !staged && !evidenceRetest && !testedDraft &&
          <button className="hub-button hub-button-primary"
            disabled={rebuilding || !capabilities?.studioReady || Boolean(confirmation)}
            onClick={() => action('test', { revision: detail.draft.revision })}>Test submitted draft</button>}
        {localDraft && canEdit && capabilities?.publicationReady && <button className="hub-button hub-button-primary"
          type="button" disabled={buildDisabled || Boolean(confirmation)}
          onClick={() => enqueue('build', { bindRevision: detail.draft.revision })}>Bind and retest for publication</button>}
        {canPublish && cutover && <button className="hub-button hub-button-primary"
          disabled={cutoverDisabled || Boolean(confirmation)}
          onClick={() => confirm('publish', detail.draft.revision, { strategy: 'cutover', original: cutover, bindingApproval })}>Review cutover</button>}
        {canPublish && <button className={`hub-button${cutover ? '' : ' hub-button-primary'}`} disabled={nativeDisabled || Boolean(confirmation)}
          onClick={() => confirm('publish', detail.draft.revision, { strategy, bindingApproval })}>
          {dualRun ? 'Review dual-run publication' : binding ? 'Review bound publication' : 'Publish revision'}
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
        {confirmation.operation === 'stage' && <p>Create an inactive n8n workflow from tested revision <strong>{confirmation.revision}</strong> for credential binding?</p>}
        {confirmation.operation === 'publish' && <>
          <p>Publish tested revision <strong>{confirmation.revision}</strong> to n8n?</p>
          {detail.draft?.sourceReview && <p>Confirm only after reviewing the source settings withheld from Codex. An isolated pass applies to this replacement draft.</p>}
          {confirmation.bindingApproval && <p>Approve the credential selections you reviewed in n8n for workflow <code>{confirmation.bindingApproval.workflowId}</code>, native version <code>{confirmation.bindingApproval.nativeVersionId}</code>.</p>}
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
               const { operation, revision, strategy, operationId, restoreOriginal, bindingApproval } = confirmation;
               action(operation, { revision, approved: true, ...(strategy && { strategy }),
                 ...(operationId && { operationId }), ...(restoreOriginal && { restoreOriginal }), ...bindingApproval });
            }}>
             {confirmation.operation === 'stage' ? 'Create inactive workflow'
               : confirmation.restoreOriginal ? 'Confirm restore original'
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

export default function Authoring({ api, openNew = false, requestId, workflowId, sourceInstance, baseVersion, from, codexTarget }) {
  const { data, loading, error, refresh } = useResource(api, openNew || requestId ? '/api/author?view=capabilities' : null);
  const capabilities = data?.capabilities;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const command = useRef(null);
  const list = () => { window.location.hash = automationLink('authoring'); };
  const select = id => { window.location.hash = automationLink('authoring', { request: id }); };
  async function create(body, build, desktop = false) {
    setFailure('');
    if (!body.request) {
      setFailure('Describe what the workflow should do.');
      return;
    }
    const fingerprint = JSON.stringify([body, build, desktop]);
    if (command.current?.fingerprint !== fingerprint) {
      command.current = { fingerprint, body: desktop ? body : { ...body, id: crypto.randomUUID(), ...(build && { build: newBuild() }) } };
    }
    const input = command.current.body;
    setBusy(true);
    try {
      const detail = await api(desktop ? desktopRoute : '/api/author', { method: 'POST', body: input });
      if (desktop && (detail?.id !== input.id || detail.provider !== 'codex' || detail.assignedBy !== 'operator')) {
        throw Error('The Codex assignment could not be confirmed. Check the request before retrying.');
      }
      command.current = null;
      select(detail.id);
    } catch (error) {
      if (desktop && error.status === 409 && error.code === 'codex_access_changed') {
        command.current = null;
        setFailure(error.message);
        return error.code;
      }
      const accepted = !error.status && await api(`/api/author/${input.id}`).catch(() => null);
      if (accepted?.id === input.id && (!desktop || sameAssignment(accepted, input)) &&
          (!build || accepted.operation?.id === input.build.operationId)) {
        command.current = null;
        select(accepted.id);
      } else setFailure(error.message);
    } finally {
      setBusy(false);
    }
  }
  const runtimeNotice = !loading && !capabilities?.configured && capabilities?.reason ? (
    <div className="hub-notice">
      {openNew && 'You can record this request now. To build and test it, resolve the following issue. '}
      {capabilities.reason}{' '}
      <button type="button" className="hub-button" onClick={refresh}>Check runtimes again</button>
    </div>
  ) : null;
  const openCreate = () => { setFailure(''); window.location.hash = automationLink('authoring', { new: '1' }); };
  return <section className="hub-auto hub-auto-section" aria-label="Authoring">
    {requestId ? <RequestDetail codexTarget={codexTarget} key={requestId} id={requestId} api={api} capabilities={capabilities} back={list}
      onChanged={select} /> : openNew ? <>
      {from ? <ReusedBrief desktopApi={api} key={from} api={api} id={from} codexTarget={codexTarget} onSubmit={create} onCancel={list} busy={busy} capabilities={capabilities} runtimeNotice={runtimeNotice}/> :
        <RequestForm desktopApi={api} codexTarget={codexTarget} key={`${workflowId ?? ''}:${sourceInstance ?? ''}:${baseVersion ?? ''}`} workflowId={workflowId}
        sourceInstance={sourceInstance} baseVersion={baseVersion} onSubmit={create}
        onCancel={list} busy={busy} capabilities={capabilities} runtimeNotice={runtimeNotice} />}
      {failure && <Failure error={failure} />}
    </> : <RequestLibrary api={api} openCreate={openCreate} select={select} />}
    {(openNew || requestId) && loading && <Loading>Checking authoring runtimes…</Loading>}
    {requestId && runtimeNotice}
    {error && <Failure error={error} retry={refresh} />}
  </section>;
}
