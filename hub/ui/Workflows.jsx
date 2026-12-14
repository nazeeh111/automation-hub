import React, { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import WorkflowGraph from './WorkflowGraph.jsx';
import BatchProgress from './BatchProgress.jsx';
import RunBrief from './RunBrief.jsx';
import RunComparison from './RunComparison.jsx';
import { isFinished } from './run-comparison.mjs';
import { Failure, label, Loading, safeLink, Status, Timestamp, useResource } from './AutomationParts.jsx';
import { automationLink } from './routes.mjs';

const workflowRoute = id => `/api/n8n/workflows/${encodeURIComponent(id)}`;
const executionRoute = (id, run) => `${workflowRoute(id)}/executions/${encodeURIComponent(run)}`;
const publishedVersion = workflow => workflow?.active === true && !workflow.archived ? workflow.activeVersionId : null;

const activeRun = run => ['new', 'queued', 'running', 'waiting'].includes(run?.status);

function pollExecution(data) {
  if (data?.observationState === 'offline') return 15_000;
  const terminal = isFinished(data?.execution);
  return terminal && !data.unresolved?.length ? 60_000 : 5_000;
}

function pollWorkflow(data) {
  if (data?.observationState === 'offline') return 15_000;
  return data?.executions?.some(activeRun) || data?.workflow?.publication === 'in_progress' ||
    data?.unresolved?.length ? 5_000 : 15_000;
}

function versionRole(workflow, versionId) {
  const current = workflow?.versionId && workflow.versionId === versionId;
  const published = publishedVersion(workflow) === versionId;
  if (current && published) return 'Current and published';
  if (published) return 'Published';
  if (current) return 'Current';
  return 'Earlier saved';
}
const actionNames = {
  publish: 'Publish workflow', unpublish: 'Unpublish workflow', run: 'Run workflow',
  retry: 'Retry execution', stop: 'Stop execution',
};

function Schedules({ schedules }) {
  if (!schedules || schedules.state === 'unknown') return <p className="hub-muted">Schedule details are unavailable.</p>;
  if (schedules.state === 'none') return <p className="hub-muted">No Schedule Trigger was found.</p>;
  return <>
    <div className="hub-evidence-meta">
      <Status value={schedules.state} />
      <span>{schedules.timezone ?? 'Time zone not reported'} · Owned by n8n</span>
    </div>
    <ul className="hub-schedule-rules">
      {schedules.triggers.map(trigger => <li key={trigger.nodeId}>
        <strong>{trigger.name}</strong>
        {trigger.rules.map((rule, index) => <dl key={index} className="hub-facts">
          {Object.entries(rule).map(([field, value]) => <div key={field}>
            <dt>{label(field.replace(/([a-z])([A-Z])/g, '$1 $2'))}</dt>
            <dd>{typeof value === 'object' ? JSON.stringify(value) : String(value)}</dd>
          </div>)}
        </dl>)}
      </li>)}
    </ul>
    {schedules.upcoming?.entries?.length > 0 && <details className="hub-disclosure">
      <summary>Upcoming projected starts</summary>
      <ul className="hub-compact-rows">{schedules.upcoming.entries.map(({ start, nodeId, nodeName }, index) => (
        <li key={`${start}-${nodeId}-${index}`}><time dateTime={start}>{new Date(start).toLocaleString(undefined, {
          timeZone: schedules.timezone, timeZoneName: 'short', month: 'short', day: 'numeric',
          hour: 'numeric', minute: '2-digit', second: '2-digit',
        })}</time>{schedules.triggers.length > 1 && nodeName && <> · {nodeName}</>}</li>
      ))}</ul>
    </details>}
    {schedules.upcoming?.state === 'partial' && <p className="hub-muted">Some n8n schedule rules couldn’t be projected.</p>}
  </>;
}

function Coverage({ scope, value }) {
  if (!value || value === 'complete') return null;
  return <p className="hub-muted">{scope} coverage: {label(value)}.</p>;
}

function LastKnown({ data, error, refresh }) {
  if (error || data?.sample || data?.observationState !== 'offline') return null;
  return <div className="hub-auto-error" role="alert">
    <p>n8n is unavailable. Showing the last successful observation from <Timestamp value={data.observedAt} fallback="an earlier read" />.</p>
    <button className="hub-button" onClick={refresh}>Retry</button>
  </div>;
}

function ActionButtons({ controls, actions, select, disabled }) {
  const visible = actions.filter(action => controls?.includes(action));
  if (!visible.length) return null;
  return <div className="hub-actions">{visible.map(action => (
    <button key={action} className={`hub-button ${['stop', 'unpublish'].includes(action) ? 'hub-button-danger' : ''}`}
      type="button" disabled={disabled} onClick={() => select(action)}>{actionNames[action]}</button>
  ))}</div>;
}

function WorkflowAction({ api, route, item, operation, close, onAccepted, onConflict }) {
  const [mode, setMode] = useState(item.runTriggers?.manual.length ? 'manual' : 'production');
  const triggers = item.runTriggers?.[mode] ?? [];
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const intent = useRef(null);
  const form = useRef(null);
  useEffect(() => { form.current?.focus(); }, []);

  async function submit(event) {
    event.preventDefault();
    if (pending) return;
    if (!intent.current) {
      const fields = new FormData(event.currentTarget);
      const body = { confirmed: true };
      if (operation === 'run') {
        body.executionMode = fields.get('executionMode');
        const trigger = fields.get('triggerNodeName');
        if (trigger) body.triggerNodeName = trigger;
      }
      if (operation === 'run' || operation === 'retry') {
        body.commandId = crypto.randomUUID();
        body.revision = item.revision;
        intent.current = body;
        setSent(true);
      }
      if (operation === 'publish') body.versionId = item.versionId;
      if (operation === 'unpublish') body.versionId = item.activeVersionId;
      if (!intent.current) intent.current = body;
    }
    setPending(true);
    setError('');
    try {
      const response = await api(`${route}/actions/${operation}`, { method: 'POST', body: intent.current });
      if (response.status === 'pending') setError('n8n is still processing this command. Check its receipt again without issuing a new command.');
      else onAccepted(response);
    } catch (error) {
      if (error.status === 409 || error.status === 404) onConflict(error.message);
      else setError(error.message);
    } finally {
      setPending(false);
    }
  }

  return <form className="hub-auto-form hub-confirm" ref={form} tabIndex={-1} onSubmit={submit}>
    <h3>Confirm {actionNames[operation].toLowerCase()}</h3>
    <p>{item.name ? item.name : `Execution ${item.id}`}{['publish', 'unpublish'].includes(operation) && (
      <> · Version <code>{operation === 'publish' ? item.versionId : item.activeVersionId}</code></>
    )}</p>
    {operation === 'run' && <>
      <label>Execution mode<select name="executionMode" value={mode} onChange={event => setMode(event.target.value)} disabled={pending || sent}>
        {!!item.runTriggers?.manual.length && <option value="manual">Manual · Current draft</option>}
        {!!item.runTriggers?.production.length && <option value="production">Production · Published version</option>}
      </select></label>
      <label>Trigger<select key={mode} name="triggerNodeName" required disabled={pending || sent}>
        {triggers.length > 1 && <option value="">Choose a trigger</option>}
        {triggers.map(name => <option key={name}>{name}</option>)}
      </select></label>
      <p>Version <code>{mode === 'manual' ? item.versionId : item.activeVersionId}</code> · This run can affect connected services.</p>
    </>}
    {error && <Failure error={error} />}
    <div className="hub-actions">
      <button className="hub-button hub-button-primary" disabled={pending || (operation === 'run' && !triggers.length)}>
        {pending ? 'Waiting for n8n…' : sent ? 'Check command receipt' : 'Confirm action'}
      </button>
      <button className="hub-button" type="button" onClick={close} disabled={pending}>Cancel</button>
    </div>
  </form>;
}

function ExecutionResult({ result, execution }) {
  const hasOutput = result.nodes?.some(node => node.preview?.length > 0);
  return <section className="hub-evidence hub-result">
    <h3>Execution result</h3>
    <div className="hub-evidence-meta">
      <Status value={execution.status}>{execution.status === 'success' ? 'Succeeded in n8n' : label(execution.status)}</Status>
      <Timestamp value={execution.stoppedAt || execution.startedAt} />
    </div>
    <p className="hub-muted">{hasOutput ? 'Output reported by n8n. Verify the workflow’s intended outcome separately.'
      : 'n8n records execution status. Verified outcomes need separate evidence.'}</p>
    {result.state !== 'available' && <p className="hub-muted">
      {result.state === 'redacted' ? 'n8n withheld some execution data.' : 'Result details are unavailable.'}
    </p>}
    {result.error && <div className="hub-run-evidence">
      <h4>Error details</h4>
      <dl className="hub-facts">
        <div><dt>Type</dt><dd>{result.error.kind}</dd></div>
        {result.error.nodeName && <div><dt>Node</dt><dd>{result.error.nodeName}</dd></div>}
        {result.error.httpStatus && <div><dt>HTTP status</dt><dd>{result.error.httpStatus}</dd></div>}
      </dl>
      {result.error.message && <p>{result.error.message}</p>}
      {result.error.messageOmitted && <p className="hub-muted">The full message is available in the native execution view.</p>}
    </div>}
    {result.nodes?.length > 0 && <ul className="hub-checks">
      {result.nodes.map((node, index) => <li key={index}>
        <div className="hub-evidence-meta">
          <strong>{node.name}</strong>
          <span>{node.runs} {node.runs === 1 ? 'run' : 'runs'}</span>
          {node.outputItemCount !== null && <span>{node.outputItemCount} output {node.outputItemCount === 1 ? 'item' : 'items'}</span>}
          {node.failed && <Status value="failed" />}
        </div>
        {node.preview?.length > 0 && <>
          <div className="hub-output" aria-label={`Output from ${node.name}`}>
            {node.preview.map((row, index) => <dl className="hub-output-fields" key={index}>
              {Object.entries(row).map(([field, value]) => <div key={field}>
                <dt>{label(field.replace(/([a-z])([A-Z])/g, '$1 $2'))}</dt>
                <dd>{value === null ? '—' : String(value)}</dd>
              </div>)}
            </dl>)}
          </div>
          <details className="hub-disclosure">
            <summary>Output preview ({node.preview.length})</summary>
            <pre className="hub-item-result">{JSON.stringify(node.preview, null, 2)}</pre>
          </details>
        </>}
      </li>)}
    </ul>}
    {result.artifacts?.length > 0 && <div className="hub-run-evidence">
      <h4>Artifact metadata</h4>
      <ul className="hub-compact-rows">{result.artifacts.map((artifact, index) => <li key={index}>
        <strong>{artifact.name || 'Unnamed artifact'}</strong>
        <span>{artifact.nodeName}</span>
        {artifact.mimeType && <span>{artifact.mimeType}</span>}
        {artifact.extension && <span>.{artifact.extension}</span>}
        {artifact.size !== null && <span>{artifact.size}{typeof artifact.size === 'number' && ' bytes'}</span>}
      </li>)}</ul>
    </div>}
    {result.state === 'available' && !result.error && !result.nodes?.length && <p className="hub-muted">No node results recorded.</p>}
  </section>;
}

function commandNotice(result, workflowId, instanceId) {
  if (result.status === 'needs_reconciliation') {
    return 'n8n might have received this command. No automatic retry was sent.';
  }
  return <>Accepted by n8n. {result.executionId ? <a href={automationLink(null, {workflow:workflowId, execution:result.executionId, instance:instanceId})}>View accepted execution</a> : 'Refresh to check the outcome.'}</>;
}

function ReceiptReview({ api, route, receipt, instanceId, onReviewed }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function review(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await api(`${route}/actions/review`, { method: 'POST',
        body: { instanceId, commandId: receipt.commandId, confirmed: true } });
      onReviewed();
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }
  return <form className="hub-auto-form viz-blocked" onSubmit={review}>
    <h3>Check an uncertain {receipt.sourceId ? 'retry' : 'run'}</h3>
    <p>n8n did not confirm the request from <Timestamp value={receipt.requestedAt} />. Check the execution history and destination before running again.</p>
    <details><summary>Command ID</summary><code>{receipt.commandId}</code></details>
    <label className="hub-review-check"><input type="checkbox" required disabled={busy} /> I checked for duplicate work and understand that a new run could repeat the action.</label>
    <div className="hub-actions"><button className="hub-button" disabled={busy}>Mark reviewed</button>
      <small>This only records your review. Nothing runs.</small></div>
    {error && <Failure error={error} />}
  </form>;
}

function SnapshotSelector({workflowId,history,value}) {
  if(!history) return null;
  const runs=history.executions ?? [], versions=history.versions ?? [];
  const published=publishedVersion(history.workflow);
  const known=value==='current' || value===`version:${published}` || runs.some(run=>value===`run:${run.id}`) || versions.some(v=>value===`version:${v.versionId}`);
  return <label className="viz-snapshot-select">Snapshot <select aria-label="Snapshot" value={value} onChange={event=>{
    const [type,...parts]=event.target.value.split(':');
    const id=parts.join(':');
    window.location.hash=automationLink(null,{workflow:workflowId,execution:type==='run'?id:null,version:type==='version'?id:null});
  }}>
    <option value="current">{published && history.workflow.versionId !== published
      ? 'Current workflow · unpublished draft' : 'Current workflow'}</option>
    {published && <option value={`version:${published}`}>Published workflow</option>}
    {!known && <option value={value}>{value}</option>}
    {runs.length>0 && <optgroup label="Executions">{runs.map(run=><option key={run.id} value={`run:${run.id}`}>Run {run.id} · {label(run.status)}</option>)}</optgroup>}
    {versions.some(v=>v.versionId!==published) && <optgroup label="Workflow versions">{versions.filter(v=>v.versionId!==published).map(v=><option key={v.versionId} value={`version:${v.versionId}`}>
      {v.versionId===history.workflow.versionId?'Current draft':'Version'} · {v.createdAt ? new Date(v.createdAt).toLocaleString() : v.versionId.slice(0,12)}</option>)}</optgroup>}
  </select></label>;
}

function Snapshot({ api, id, item, type, close, onChanged, workflowName,history,historyError,retryHistory,instanceId,sample }) {
  const route = type === 'execution' ? executionRoute(id, item.id)
    : `${workflowRoute(id)}/versions/${encodeURIComponent(item.versionId)}`;
  const { data, error, loading, refresh } = useResource(api, route, type === 'execution' && !sample ? pollExecution : 0);
  const [operation, setOperation] = useState('');
  const [actionItem, setActionItem] = useState(null);
  const [accepted, setAccepted] = useState('');
  const heading = useRef(null);
  const external = safeLink(data?.url);
  useEffect(() => { heading.current?.focus(); }, []);
  return <div className="hub-detail-stack">
    <div className="hub-section-heading hub-desk-heading"><div>
      <button className="hub-button hub-button-plain" onClick={close} disabled={Boolean(operation)}><Icon name="back" /> Workflow overview</button>
      <h1 className="hub-detail-title" ref={heading} tabIndex={-1}>{workflowName || 'Workflow snapshot'}</h1>
      <div className="hub-evidence-meta"><span>{type === 'execution' ? 'Executed version' :
        history?.workflow ? versionRole(history.workflow, item.versionId) + ' version' : 'Saved version'}</span>
         {data?.execution && <><span>Run {data.execution.id}</span><Timestamp value={data.execution.startedAt}/></>}
         {(type==='execution' ? data?.execution?.versionId : item.versionId) &&
           <code>{type==='execution' ? data.execution.versionId : item.versionId}</code>}</div></div>
      <div className="hub-actions">
        {!sample && <button className="hub-button" aria-label="Refresh snapshot" disabled={loading || Boolean(operation)} onClick={refresh}><Icon name="refresh" /> Refresh</button>}
        {external && <a href={external} target="_blank" rel="noreferrer" className="hub-button"><Icon name="external" /> Open in n8n</a>}
      </div>
    </div>
    {loading && !data && <Loading>Loading {type} snapshot…</Loading>}
    {error && <Failure error={error} retry={refresh} />}
    <LastKnown data={data} error={error} refresh={refresh} />
    {accepted && <p className="hub-notice" role="status">{accepted}</p>}
    {data && <>
      {data.unresolved?.map(receipt => <ReceiptReview key={receipt.commandId} api={api} route={route} receipt={receipt}
        instanceId={instanceId} onReviewed={() => { setAccepted('Review recorded. No retry was sent.'); refresh(); onChanged(); }} />)}
      {data.execution && <RunBrief history={history} data={data} sample={sample}>
        {!sample && <BatchProgress api={api} instanceId={instanceId} workflowId={id} executionId={data.execution.id} />}
        {!error && isFinished(data.execution) && <RunComparison api={api} current={data}
          instanceId={instanceId} workflowId={id} currentId={item.id} sample={sample}
          history={history} historyError={historyError} retryHistory={retryHistory} executionRoute={executionRoute} />}
      </RunBrief>}
      <section className="hub-evidence hub-graph-section"><div className="viz-snapshot-bar"><h2>{label(type)} graph</h2>
        <SnapshotSelector history={history} workflowId={id} value={type==='execution'?`run:${item.id}`:`version:${item.versionId}`}/></div>
        <WorkflowGraph graph={data.graph} graphSource={data.graphSource} url={data.url} results={data.result?.nodes} result={data.result} execution={data.execution} schedules={data.schedules}
          versionId={type==='execution'?data.execution?.versionId:item.versionId} snapshotLabel={type==='execution'?'Execution':'Version'} />
      </section>
      {data.result && <ExecutionResult result={data.result} execution={data.execution} />}
      {data.execution && <section className="hub-evidence">
        <h3>Execution metadata</h3>
        <div className="hub-evidence-meta"><Status value={data.execution.status} /><span>{label(data.execution.mode)} mode</span></div>
         <details className="hub-disclosure"><summary>Times and identifiers</summary><dl className="hub-facts">
           <div><dt>Execution</dt><dd><code>{data.execution.id}</code></dd></div>
          <div><dt>Started</dt><dd><Timestamp value={data.execution.startedAt} /></dd></div>
          <div><dt>Stopped</dt><dd><Timestamp value={data.execution.stoppedAt} /></dd></div>
          {data.execution.waitTill && <div><dt>Waiting until</dt><dd><Timestamp value={data.execution.waitTill} /></dd></div>}
          {data.execution.retryOf && <div><dt>Retry of</dt><dd>{data.execution.retryOf}</dd></div>}
          {data.execution.versionId && <div><dt>Version</dt><dd><code>{data.execution.versionId}</code></dd></div>}
         </dl></details>
        <ActionButtons controls={data.execution.controls} actions={data.unresolved?.length ? ['stop'] : ['retry', 'stop']} select={action => {
          setActionItem(data.execution);
          setOperation(action);
        }}
          disabled={Boolean(operation || error || loading || data.observationState === 'offline')} />
      </section>}
      {operation && <WorkflowAction key={operation} api={api} route={route} item={actionItem} operation={operation}
        onConflict={message => { setOperation(''); setAccepted(message); refresh(); }}
        close={() => setOperation('')} onAccepted={result => {
          setOperation('');
          setAccepted(commandNotice(result, id, instanceId));
          refresh();
          onChanged();
        }} />}
      {data.schedules && <section className="hub-evidence"><h3>Version schedule</h3><Schedules schedules={data.schedules} /></section>}
    </>}
  </div>;
}

function ProviderAccess({ api, workflowId, instanceId, versionId, published, openByDefault }) {
  const [open, setOpen] = useState(openByDefault);
  const disclosure = useRef(null);
  useEffect(() => {
    if (openByDefault) {
      setOpen(true);
      disclosure.current?.scrollIntoView({ block: 'start' });
    }
  }, [openByDefault]);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(null);
  const [message, setMessage] = useState('');
  const route = '/api/author/provider-grants';
  const selection = { workflowId, instanceId, versionId };
  const { data, loading, error, refresh } = useResource(api, open ? `${route}?${new URLSearchParams(selection)}` : null);
  const state = saved ?? data;

  const managers = state?.providers.filter(item => item.current) ?? [];

  async function change(provider, granted, controls) {
    if (!state || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const next = await api(route, { method: 'POST', body: {
        ...selection, providerId: provider.id, granted, controls, expectedRevision: state.revision,
      } });
      setSaved(next);
      if (controls !== undefined) setMessage(controls ? `${provider.id} can operate this published version.` :
        `Live controls removed. ${provider.id} can still propose edits.`);
      else setMessage(granted ? `Granted ${provider.id} access to this version.` : `Revoked ${provider.id} access.`);
    } catch (failure) {
      setSaved(null);
      setMessage(failure.message);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  return <details ref={disclosure} className="viz-disclosure" open={open} onToggle={event => {
    setOpen(event.currentTarget.open);
    if (!event.currentTarget.open) { setSaved(null); setMessage(''); }
  }}>
    <summary>Provider access</summary>
    {open && <div className="hub-detail-stack">
      <p>Enrolled providers can inspect this version and propose a revision for Studio review.</p>
      {loading && !state && <Loading>Checking provider access…</Loading>}
      {error && <Failure error={error} retry={refresh} />}
      {state?.providers.length === 0 && <p>No author providers are enrolled.</p>}
      {state?.providers.length > 0 && <ul className="hub-compact-rows">
        {state.providers.map(provider => <li key={provider.id}>
          <strong>{provider.id}</strong>
          {provider.current && <span>Current version</span>}
          {provider.granted && !provider.current && <span>Needs a grant for this version</span>}
          {!provider.current && <button type="button" className="hub-button" disabled={busy || Boolean(error)}
            onClick={() => change(provider, true)}>Grant {provider.id}</button>}
          {provider.granted && <button type="button" className="hub-button" disabled={busy || Boolean(error)}
            onClick={() => change(provider, false)}>Revoke {provider.id}</button>}
        </li>)}
      </ul>}
      {managers.length > 0 && <section className="hub-evidence">
        <h3>Live controls</h3>
        <p>Allow a provider to start eligible runs, stop individual runs, pause future triggers and resume only what it paused.
          New versions need a new grant.</p>
        {!published && <p>Only a published current version can receive new controls.</p>}
        <ul className="hub-compact-rows">
          {managers.filter(item => item.controls || published).map(item => <li key={item.id}>
            <strong>{item.id}</strong>
            <span>{item.controls ? 'Allowed' : 'Drafts only'}</span>
            <button type="button" className="hub-button" disabled={busy || Boolean(error)}
              aria-label={`${item.controls ? 'Remove' : 'Allow'} live controls for ${item.id}`}
              onClick={() => change(item, true, !item.controls)}>
              {item.controls ? 'Remove live controls' : 'Allow live controls'}
            </button>
          </li>)}
        </ul>
      </section>}
      {message && <p className="hub-notice" role="status">{message}</p>}
    </div>}
  </details>;
}

function WorkflowDetail({ api, id, executionId, versionId, workflowName, onChanged, instanceId,sample,openProviderAccess }) {
  const route = workflowRoute(id);
  const historyPoll = executionId || versionId ? 30_000 : pollWorkflow;
  const { data, loading, error, refresh } = useResource(api, route, sample ? 0 : historyPoll);
  const snapshot = executionId ? { type: 'execution', item: { id: executionId } } :
    versionId ? {type:'version',item:{versionId}} : null;
  const [operation, setOperation] = useState('');
  const [actionItem, setActionItem] = useState(null);
  const [accepted, setAccepted] = useState('');
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, [executionId,versionId]);
  if (snapshot) return <Snapshot key={`${snapshot.type}:${executionId ?? versionId}`} api={api} id={id} {...snapshot} history={data} historyError={error} retryHistory={refresh}
    workflowName={workflowName} instanceId={instanceId} sample={sample} close={() => {
    window.location.hash = automationLink(null, { workflow: id });
  }} onChanged={() => {
    refresh(); onChanged();
  }} />;
  const workflow = data?.workflow;
  const currentGraph = data?.graph && data.observationState === 'observed' &&
    data.observations?.graph?.observationState === 'observed' && !error;
  const external = safeLink(workflow?.url);
  const hasDraft = publishedVersion(workflow) && workflow.versionId && workflow.activeVersionId !== workflow.versionId;
  return <div className="hub-detail-stack">
    <div className="hub-section-heading hub-desk-heading">
      <div>
        <h1 className="hub-detail-title" ref={heading} tabIndex={-1}>{workflow?.name ?? workflowName ?? 'Workflow details'}</h1>
        {workflow && <div className="hub-evidence-meta">
          <Status value={workflow.state} />
          <span>Observed <Timestamp value={data.observedAt} /></span>
          {hasDraft && <span>Saved draft differs from published version</span>}
        </div>}
      </div>
      <div className="hub-actions">
        {!sample && instanceId && workflow?.versionId && currentGraph && <a
            href={automationLink('authoring',{new:'1',workflow:id,instance:instanceId,baseVersion:workflow.versionId})}
            className="hub-button">Propose revision</a>}
        <button className="hub-button hub-icon-button" aria-label="Refresh details" title="Refresh details"
          onClick={refresh} disabled={loading || Boolean(operation)}><Icon name="refresh" /></button>
        {external && <a href={external} target="_blank" rel="noreferrer" className="hub-button"><Icon name="external" /> Edit in n8n</a>}
      </div>
    </div>
    {loading && !data && <Loading>Loading workflow details…</Loading>}
    {error && <Failure error={error} retry={refresh} />}
    <LastKnown data={data} error={error} refresh={refresh} />
    {accepted && <p className="hub-notice" role="status">{accepted}</p>}
    {workflow && <>
      {workflow.publication && <p className="hub-notice" role="status">{workflow.publication === 'in_progress'
        ? 'n8n is activating triggers. Wait for publication to finish.'
        : workflow.publication === 'partial' ? 'Only some triggers activated. Check the workflow in n8n.'
          : 'The last publication failed. Check trigger settings in n8n.'}</p>}
      {data.unresolved?.map(receipt => <ReceiptReview key={receipt.commandId} api={api} route={route} receipt={receipt}
        instanceId={instanceId} onReviewed={() => { setAccepted('Review recorded. No run was sent.'); refresh(); onChanged(); }} />)}
      <div className="hub-workflow-actions">
        <ActionButtons controls={currentGraph ? workflow.controls : []} actions={data.unresolved?.length ? ['publish', 'unpublish'] : ['run', 'publish', 'unpublish']} select={action => {
          setActionItem(workflow);
          setOperation(action);
        }}
          disabled={Boolean(operation || error || loading || data.observationState === 'offline')} />
      </div>
      {operation && (!currentGraph || actionItem.revision !== workflow.revision)
        ? <div className="hub-notice" role="status">Review the current graph before continuing. <button type="button" className="hub-button" onClick={() => setOperation('')}>Close confirmation</button></div>
        : operation && <WorkflowAction key={operation} api={api} route={route} item={actionItem} operation={operation}
        onConflict={message => { setOperation(''); setAccepted(message); refresh(); onChanged(); }}
        close={() => setOperation('')} onAccepted={result => {
          setOperation('');
           setAccepted(commandNotice(result, id, instanceId));
          refresh();
          onChanged();
        }} />}
      {workflow.latestExecution ? <LatestRunBrief key={`${workflow.latestExecution.id}:${workflow.latestExecution.status}`}
        api={api} history={data} sample={sample} instanceId={instanceId} /> :
        <RunBrief history={data} sample={sample}>
          {!sample && <BatchProgress api={api} instanceId={instanceId} workflowId={id}/>}
        </RunBrief>}
      <section className="hub-evidence hub-graph-section"><div className="viz-snapshot-bar"><h2>{currentGraph || sample ? 'Current graph' : data.graph ? 'Last known graph' : 'Graph unavailable'}</h2>
        <SnapshotSelector workflowId={id} history={data} value="current"/></div>
        {!sample && !currentGraph && data.graph && <p className="hub-muted">Last observed <Timestamp value={data.observations?.graph?.observedAt} />. Refresh before editing or publishing.</p>}
        <WorkflowGraph graph={data.graph} versionId={data.graphVersionId ?? workflow.versionId} snapshotLabel={currentGraph || sample ? 'Current' : 'Last known'}
          schedules={data.schedules?.versionId===workflow.versionId ? data.schedules : null}/></section>
      {!sample && instanceId && workflow.versionId && currentGraph &&
        <ProviderAccess key={`${instanceId}:${id}:${workflow.versionId}`} api={api} workflowId={id}
          instanceId={instanceId} versionId={workflow.versionId} published={workflow.active && workflow.activeVersionId === workflow.versionId}
          openByDefault={openProviderAccess} />}
      <details className="viz-disclosure"><summary>Triggers &amp; schedule</summary>
        {hasDraft && <p className="hub-muted">Schedule from the published version.</p>}<Schedules schedules={data.schedules} /></details>
      <section className="hub-evidence">
        <h2>Execution timeline</h2>
        <Coverage scope="Execution" value={data.coverage?.executions} />
        {data.executions.length > 0 ? <ul className="hub-object-list">
          {data.executions.map(item => <li key={item.id}>
            <button className="hub-object-button" aria-label={`Execution ${item.id}: ${label(item.status)}, ${item.startedAt || 'start time unknown'}`} onClick={() => {
              window.location.hash = automationLink(null, { workflow: id, execution: item.id });
            }} disabled={Boolean(operation)}>
              <span className="hub-object-name">{label(item.mode)} run</span>
              <Timestamp value={item.startedAt} /><Status value={item.status} /><Icon name="arrow" />
            </button>
          </li>)}
         </ul> : <p className="hub-muted">{data.coverage?.executions === 'complete' ? 'No executions were returned.' : 'No execution records in the available history.'}</p>}
      </section>
      <section className="hub-evidence">
        <h2>Version history</h2>
        <Coverage scope="Version history" value={data.coverage?.versions} />
        {data.versions.length > 0 ? <ul className="hub-object-list">
          {data.versions.map(item => <li key={item.versionId}>
            <button className="hub-object-button" aria-label={`Inspect version ${item.versionId}`} onClick={() => {window.location.hash=automationLink(null,{workflow:id,version:item.versionId});}} disabled={Boolean(operation)}>
              <span className="hub-object-name">
                <strong>{item.name || 'Saved workflow version'}</strong>
              </span>
              <Timestamp value={item.createdAt} />
               <span>{versionRole(workflow, item.versionId)}</span>
              <Icon name="arrow" />
            </button>
          </li>)}
        </ul> : <p className="hub-muted">No versions were returned.</p>}
      </section>
    </>}
  </div>;
}

function LatestRunBrief({api, history, sample, instanceId}) {
  const {workflow} = history;
  const latest = workflow.latestExecution;
  const active = activeRun(latest);
  const snapshot = useResource(api, executionRoute(workflow.id, latest.id), active && !sample ? 5_000 : 0);
  return <RunBrief history={history} data={snapshot.data} sample={sample}>
    {snapshot.error && <p className="viz-brief-note">Run details could not be refreshed.</p>}
    {!sample && <BatchProgress api={api} instanceId={instanceId} workflowId={workflow.id}/>}
    <a className="viz-brief-link" aria-label={`Latest execution ${latest.id}: ${label(latest.status)}`}
      href={automationLink(null,{workflow:workflow.id, execution:latest.id, instance:instanceId})}>View latest run <Icon name="arrow"/></a>
  </RunBrief>;
}

export default function Workflows({ api, resource, workflowId, workflowName, executionId,versionId,sample,openProviderAccess }) {
  const { data, loading, error, refresh } = resource;
  const current = data;
  const connection = current?.connection;
  const ready = connection?.state === 'ready';
  const deployment = useResource(api, !sample && !workflowId ? '/api/deployment' : null);
  const local = deployment.data?.deployment === 'local';

  return <section className="hub-auto-section" aria-label="n8n workflows">
    {workflowId ? <WorkflowDetail key={`${connection?.instanceId ?? ''}:${workflowId}`} id={workflowId} executionId={executionId} api={api}
      workflowName={workflowName} onChanged={refresh} versionId={versionId} instanceId={connection?.instanceId} sample={sample} openProviderAccess={openProviderAccess}/> : <>
      {error && <Failure error={error} retry={refresh} />}
      {loading && !current && <Loading>Reading workflow inventory…</Loading>}
      {connection && (sample ? <header className="hub-desk-heading">
        <h1>No sample workflows visible</h1>
      </header> : <div className="hub-auto viz-library-home hub-first-use">
        <header className="hub-desk-heading">
          <h1>Create an automation</h1>
          <p>{ready ? 'n8n returned no workflows. Start with a brief or check the read permissions for this workspace.'
            : local ? 'Describe a new workflow for Codex or connect your n8n workspace.' : 'Connect n8n to see workflows and executions from this workspace.'}</p>
          {connection.state==='unavailable' && <p>n8n is unavailable.{current.observedAt &&
            <> Last observed <Timestamp value={current.observedAt}/>.</>}</p>}
          <div className="hub-actions">
            <a className="hub-button hub-button-primary" href={automationLink('authoring',{new:'1'})}>
              <Icon name="plus"/> {local ? 'Create with Codex' : 'Open Studio'}
            </a>
            <a className="hub-button" href={automationLink('setup',{source:'live'})}>{ready ? 'Connection settings' : 'Connect n8n'}</a>
          </div>
        </header>
        <section aria-labelledby="creation-setup" className="hub-first-steps">
          <h2 id="creation-setup">From brief to first run</h2>
          <ol>
            <li><strong>Describe the result</strong><span>Give the trigger, time zone and one example of a correct result.</span></li>
            <li><strong>Review the test in Studio</strong><span>Check the output and see which steps used sample data.</span></li>
            <li><strong>Approve the version</strong><span>Bind credentials in n8n if needed. After publication, follow the execution in Run monitor.</span></li>
          </ol>
        </section>
        <aside className="hub-first-sample" aria-labelledby="sample-case">
          <h2 id="sample-case">Two runs, two outcomes</h2>
          <p>Both dispatch runs succeeded. Trace the branch that produced a release file.</p>
          <dl>
            <div><dt>Run 1</dt><dd>Released</dd></div>
            <div><dt>Run 2</dt><dd>Held</dd></div>
          </dl>
          <a className="hub-button" href={automationLink(null,{source:'sample'})}>Explore sample run <Icon name="arrow"/></a>
          <small>Read-only recording · No account needed</small>
        </aside>
        <details className="hub-disclosure">
          <summary>Accounts and keys</summary>
          <dl className="hub-facts">
            {local ? <div><dt>Draft with Codex</dt><dd>Studio uses your existing Codex CLI sign-in. If the CLI is missing, install it with <code>npm install -g @openai/codex</code>. To sign in with ChatGPT, run <code>codex login</code>. No OpenAI or n8n API key is needed for a local draft.</dd></div> : <div><dt>Draft with an agent</dt><dd>Connect a compatible MCP client to n8n. Studio’s built-in Codex action needs its own CLI installation and sign-in on the Hub host.</dd></div>}
            <div><dt>Read or publish in n8n</dt><dd>Create an n8n read key to load workflows and runs. Use a separate n8n publication key when you’re ready to publish.</dd></div>
            <div><dt>Credentials used by a workflow</dt><dd>Add a service credential in n8n only when the workflow calls that service, such as OpenAI.</dd></div>
          </dl>
          <p className="hub-muted">To use a Codex Desktop session, enroll its author in Connection settings and choose Save for Codex in Studio.</p>
        </details>
      </div>)}
    </>}
  </section>;
}
