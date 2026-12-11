import React, { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import WorkflowGraph from './WorkflowGraph.jsx';
import BatchProgress from './BatchProgress.jsx';
import RunBrief from './RunBrief.jsx';
import { Failure, label, Loading, safeLink, Status, Timestamp, useResource } from './AutomationParts.jsx';
import { automationLink } from './routes.mjs';

const workflowRoute = id => `/api/n8n/workflows/${encodeURIComponent(id)}`;
const executionRoute = (id, run) => `${workflowRoute(id)}/executions/${encodeURIComponent(run)}`;
const publishedVersion = workflow => workflow?.active === true && !workflow.archived ? workflow.activeVersionId : null;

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
      <ul className="hub-compact-rows">{schedules.upcoming.entries.map(({ start, nodeId }, index) => (
        <li key={`${start}-${nodeId}-${index}`}><Timestamp value={start} /></li>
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
        const trigger = fields.get('triggerNodeName')?.trim();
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
    <p>{item.name ? item.name : `Execution ${item.id}`}{operation === 'publish' && item.versionId && (
      <> · Version <code>{item.versionId}</code></>
    )}</p>
    {operation === 'run' && <>
      <label>Execution mode<select name="executionMode" disabled={pending || sent}>
        <option value="manual">Manual</option>{item.active && <option value="production">Production</option>}
      </select></label>
      <label>Trigger node name (optional)<input name="triggerNodeName" disabled={pending || sent} /></label>
    </>}
    {error && <Failure error={error} />}
    <div className="hub-actions">
      <button className="hub-button hub-button-primary" disabled={pending}>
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
    return 'n8n might have received this command. Check the workflow’s execution history before sending it again.';
  }
  return <>Accepted by n8n. {result.executionId ? <a href={automationLink(null, {workflow:workflowId, execution:result.executionId, instance:instanceId})}>View accepted execution</a> : 'Refresh to check the outcome.'}</>;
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

function Snapshot({ api, id, item, type, close, onChanged, workflowName,history,instanceId,sample }) {
  const route = type === 'execution' ? executionRoute(id, item.id)
    : `${workflowRoute(id)}/versions/${encodeURIComponent(item.versionId)}`;
  const { data, error, loading, refresh } = useResource(api, route, type === 'execution' && !sample ? 5_000 : 0);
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
      {data.execution && <RunBrief history={history} data={data} sample={sample}>
        {!sample && <BatchProgress api={api} instanceId={instanceId} workflowId={id} executionId={data.execution.id} />}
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
        <ActionButtons controls={data.execution.controls} actions={['retry', 'stop']} select={action => {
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

function ProviderAccess({ api, workflowId, instanceId, versionId, openByDefault }) {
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

  async function change(provider, granted) {
    if (!state || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const next = await api(route, { method: 'POST', body: {
        ...selection, providerId: provider.id, granted, expectedRevision: state.revision,
      } });
      setSaved(next);
      setMessage(granted ? `Granted ${provider.id} access to this version.` : `Revoked ${provider.id} access.`);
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
      {message && <p className="hub-notice" role="status">{message}</p>}
    </div>}
  </details>;
}

function WorkflowDetail({ api, id, executionId, versionId, workflowName, onChanged, instanceId,sample,openProviderAccess }) {
  const route = workflowRoute(id);
  const { data, loading, error, refresh } = useResource(api, route, sample ? 0 : 5_000);
  const snapshot = executionId ? { type: 'execution', item: { id: executionId } } :
    versionId ? {type:'version',item:{versionId}} : null;
  const [operation, setOperation] = useState('');
  const [actionItem, setActionItem] = useState(null);
  const [accepted, setAccepted] = useState('');
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, [executionId,versionId]);
  if (snapshot) return <Snapshot key={`${snapshot.type}:${executionId ?? versionId}`} api={api} id={id} {...snapshot} history={data}
    workflowName={workflowName} instanceId={instanceId} sample={sample} close={() => {
    window.location.hash = automationLink(null, { workflow: id });
  }} onChanged={() => {
    refresh(); onChanged();
  }} />;
  const workflow = data?.workflow;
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
        {!sample && instanceId && workflow?.versionId && data?.observationState==='observed' &&
          data.observations?.graph?.observationState !== 'offline' && <a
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
      <div className="hub-workflow-actions">
        <ActionButtons controls={workflow.controls} actions={['run', 'publish', 'unpublish']} select={action => {
          setActionItem(workflow);
          setOperation(action);
        }}
          disabled={Boolean(operation || error || loading || data.observationState === 'offline')} />
      </div>
      {operation && <WorkflowAction key={operation} api={api} route={route} item={actionItem} operation={operation}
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
      <section className="hub-evidence hub-graph-section"><div className="viz-snapshot-bar"><h2>Current graph</h2>
        <SnapshotSelector workflowId={id} history={data} value="current"/></div><WorkflowGraph graph={data.graph} versionId={workflow.versionId} snapshotLabel="Current"
          schedules={data.schedules?.versionId===workflow.versionId ? data.schedules : null}/></section>
      {!sample && instanceId && workflow.versionId && data.observationState === 'observed' &&
        data.observations?.graph?.observationState !== 'offline' &&
        <ProviderAccess key={`${instanceId}:${id}:${workflow.versionId}`} api={api} workflowId={id}
          instanceId={instanceId} versionId={workflow.versionId} openByDefault={openProviderAccess} />}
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
  const active = ['new','queued','running','waiting'].includes(latest.status);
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
      </header> : <div className="viz-library-home">
        <header className="hub-desk-heading">
          <h1>{ready ? 'No workflows visible' : 'Create an automation'}</h1>
          <p>{ready ? 'Start a draft or check the read permissions for this workspace.'
            : local ? 'Build and test a new draft locally with Codex before connecting an n8n workspace.' : 'Connect n8n to see workflows and executions from this workspace.'}</p>
          {connection.state==='unavailable' && <p>n8n is unavailable.{current.observedAt &&
            <> Last observed <Timestamp value={current.observedAt}/>.</>}</p>}
          <div className="hub-actions">
            <a className="hub-button hub-button-primary" href={automationLink('authoring',{new:'1'})}>
              <Icon name="plus"/> {local ? 'Create with Codex' : 'Open Studio'}
            </a>
            <a className="hub-button" href={automationLink('setup',{source:'live'})}>{ready ? 'Connection settings' : 'Connect n8n'}</a>
            <a className="hub-button hub-button-plain" href={automationLink(null,{source:'sample'})}>Explore sample run <Icon name="arrow"/></a>
          </div>
        </header>
        <section aria-labelledby="creation-setup">
          <h2 id="creation-setup">Accounts and keys</h2>
          <dl className="hub-facts">
            {local ? <div><dt>Draft with Codex</dt><dd>In Terminal, install the Codex CLI with <code>npm install -g @openai/codex</code>, then run <code>codex login</code> and sign in with ChatGPT. Studio uses that sign-in for local drafts. No OpenAI or n8n API key is needed for this path.</dd></div> : <div><dt>Draft with an agent</dt><dd>Connect a compatible MCP client to n8n. Studio’s built-in Codex action needs its own CLI installation and sign-in on the Hub host.</dd></div>}
            <div><dt>Read or publish in n8n</dt><dd>Create an n8n read key to load workflows and runs. Use a separate n8n publication key when you’re ready to publish.</dd></div>
            <div><dt>Credentials used by a workflow</dt><dd>Add a service credential in n8n only when the workflow calls that service, such as OpenAI.</dd></div>
          </dl>
          <p className="hub-muted">Enrolled GrokBot and other CLI authors can submit drafts for review in Studio.</p>
        </section>
      </div>)}
    </>}
  </section>;
}
