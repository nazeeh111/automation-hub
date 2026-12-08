import React, { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import WorkflowGraph from './WorkflowGraph.jsx';
import { Empty, Failure, label, Loading, safeLink, Status, Timestamp, useResource } from './AutomationParts.jsx';
import { automationLink } from './routes.mjs';

const workflowRoute = id => `/api/n8n/workflows/${encodeURIComponent(id)}`;
const executionRoute = (id, run) => `${workflowRoute(id)}/executions/${encodeURIComponent(run)}`;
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

function commandNotice(result) {
  if (result.status === 'needs_reconciliation') {
    return 'n8n might have received this command. Check the workflow’s execution history before sending it again.';
  }
  return `Accepted by n8n${result.executionId ? ` · Execution ${result.executionId}` : ''}. Refresh to check the outcome.`;
}

function Snapshot({ api, id, item, type, close, onChanged }) {
  const route = type === 'execution' ? executionRoute(id, item.id)
    : `${workflowRoute(id)}/versions/${encodeURIComponent(item.versionId)}`;
  const { data, error, loading, refresh } = useResource(api, route);
  const [operation, setOperation] = useState('');
  const [accepted, setAccepted] = useState('');
  const heading = useRef(null);
  const external = safeLink(data?.url);
  useEffect(() => { heading.current?.focus(); }, []);
  return <div className="hub-detail-stack">
    <div className="hub-section-heading"><div><button className="hub-button hub-button-plain" onClick={close} disabled={Boolean(operation)}><Icon name="back" /> Back to workflow</button>
      <h2 className="hub-detail-title" ref={heading} tabIndex={-1}>
        {type === 'execution' ? `Execution ${item.id}` : `Version ${item.versionId}`}
      </h2></div>
      <div className="hub-actions">
        <button className="hub-button" disabled={loading || Boolean(operation)} onClick={refresh}><Icon name="refresh" /> Refresh snapshot</button>
        {external && <a href={external} target="_blank" rel="noreferrer" className="hub-button"><Icon name="external" /> Open in n8n</a>}
      </div>
    </div>
    {loading && !data && <Loading>Loading {type} snapshot…</Loading>}
    {error && <Failure error={error} retry={refresh} />}
    {accepted && <p className="hub-notice" role="status">{accepted}</p>}
    {data && <>
      {data.result && <ExecutionResult result={data.result} execution={data.execution} />}
      <section className="hub-evidence"><h3>{label(type)} graph</h3><WorkflowGraph graph={data.graph} results={data.result?.nodes} /></section>
      {data.execution && <section className="hub-evidence">
        <h3>Execution metadata</h3>
        <div className="hub-evidence-meta"><Status value={data.execution.status} /><span>{label(data.execution.mode)} mode</span></div>
        <dl className="hub-facts">
          <div><dt>Started</dt><dd><Timestamp value={data.execution.startedAt} /></dd></div>
          <div><dt>Stopped</dt><dd><Timestamp value={data.execution.stoppedAt} /></dd></div>
          {data.execution.waitTill && <div><dt>Waiting until</dt><dd><Timestamp value={data.execution.waitTill} /></dd></div>}
          {data.execution.retryOf && <div><dt>Retry of</dt><dd>{data.execution.retryOf}</dd></div>}
          {data.execution.versionId && <div><dt>Version</dt><dd><code>{data.execution.versionId}</code></dd></div>}
        </dl>
        <ActionButtons controls={data.execution.controls} actions={['retry', 'stop']} select={setOperation}
          disabled={Boolean(operation || error || loading)} />
      </section>}
      {operation && <WorkflowAction key={operation} api={api} route={route} item={data.execution} operation={operation}
        onConflict={message => { setOperation(''); setAccepted(message); refresh(); }}
        close={() => setOperation('')} onAccepted={result => {
          setOperation('');
          setAccepted(commandNotice(result));
          refresh();
          onChanged();
        }} />}
      {data.schedules && <section className="hub-evidence"><h3>Version schedule</h3><Schedules schedules={data.schedules} /></section>}
    </>}
  </div>;
}

function WorkflowDetail({ api, id, executionId, close, onChanged }) {
  const route = workflowRoute(id);
  const { data, loading, error, refresh } = useResource(api, route);
  const [version, setVersion] = useState(null);
  const snapshot = executionId ? { type: 'execution', item: { id: executionId } } : version;
  const [operation, setOperation] = useState('');
  const [accepted, setAccepted] = useState('');
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, [snapshot]);
  if (snapshot) return <Snapshot key={executionId ?? version.item.versionId} api={api} id={id} {...snapshot} close={() => {
    if (executionId) window.location.hash = automationLink(null, { workflow: id });
    else setVersion(null);
  }} onChanged={() => {
    refresh(); onChanged();
  }} />;
  const workflow = data?.workflow;
  const external = safeLink(workflow?.url);
  const hasDraft = workflow?.activeVersionId && workflow.versionId && workflow.activeVersionId !== workflow.versionId;
  return <div className="hub-detail-stack">
    <div className="hub-section-heading">
      <div><button className="hub-button hub-button-plain" onClick={close} disabled={Boolean(operation)}><Icon name="back" /> Back to workflows</button>
        <h2 className="hub-detail-title" ref={heading} tabIndex={-1}>{workflow?.name ?? 'Workflow details'}</h2>
        {workflow && <div className="hub-evidence-meta">
          <Status value={workflow.state} />
          <span>Observed <Timestamp value={data.observedAt} /></span>
          {hasDraft && <span>Saved draft differs from published version</span>}
        </div>}
      </div>
      <div className="hub-actions">
        <button className="hub-button" onClick={refresh} disabled={loading || Boolean(operation)}><Icon name="refresh" /> Refresh details</button>
        {external && <a href={external} target="_blank" rel="noreferrer" className="hub-button"><Icon name="external" /> Open in n8n</a>}
      </div>
    </div>
    {loading && !data && <Loading>Loading workflow details…</Loading>}
    {error && <Failure error={error} retry={refresh} />}
    {accepted && <p className="hub-notice" role="status">{accepted}</p>}
    {workflow && <>
      <ActionButtons controls={workflow.controls} actions={['run', 'publish', 'unpublish']} select={setOperation}
        disabled={Boolean(operation || error || loading)} />
      {operation && <WorkflowAction key={operation} api={api} route={route} item={workflow} operation={operation}
        onConflict={message => { setOperation(''); setAccepted(message); refresh(); onChanged(); }}
        close={() => setOperation('')} onAccepted={result => {
          setOperation('');
          setAccepted(commandNotice(result));
          refresh();
          onChanged();
        }} />}
      <section className="hub-evidence"><h3>Current graph</h3><WorkflowGraph graph={data.graph} /></section>
      <section className="hub-evidence"><h3>Schedule</h3><Schedules schedules={data.schedules} /></section>
      <section className="hub-evidence">
        <h3>Execution history</h3>
        <Coverage scope="Execution" value={data.coverage?.executions} />
        {data.executions.length > 0 ? <ul className="hub-object-list">
          {data.executions.map(item => <li key={item.id}>
            <button className="hub-object-button" onClick={() => {
              window.location.hash = automationLink(null, { workflow: id, execution: item.id });
            }} disabled={Boolean(operation)}>
              <span className="hub-object-name">Execution <code>{item.id}</code></span>
              <Timestamp value={item.startedAt} /><Status value={item.status} /><Icon name="arrow" />
            </button>
          </li>)}
        </ul> : <p className="hub-muted">No executions were returned.</p>}
      </section>
      <section className="hub-evidence">
        <h3>Version history</h3>
        <Coverage scope="Version history" value={data.coverage?.versions} />
        {data.versions.length > 0 ? <ul className="hub-object-list">
          {data.versions.map(item => <li key={item.versionId}>
            <button className="hub-object-button" onClick={() => setVersion({ type: 'version', item })} disabled={Boolean(operation)}>
              <span className="hub-object-name">{item.name || <code>{item.versionId}</code>}</span>
              <Timestamp value={item.createdAt} />
              <span>{item.versionId === workflow.activeVersionId ? 'Published' : item.versionId === workflow.versionId ? 'Current' : 'Earlier'}</span>
              <Icon name="arrow" />
            </button>
          </li>)}
        </ul> : <p className="hub-muted">No versions were returned.</p>}
      </section>
    </>}
  </div>;
}

function WorkflowList({ workflows, observedAt, isCurrent }) {
  return <div className="hub-workflow-table">
    <div className="hub-workflow-header" aria-hidden="true"><span>Workflow</span><span>Publication</span><span>Latest execution</span></div>
    <ul className="hub-object-list">
      {workflows.map(workflow => <li key={workflow.id}>
        <div className="hub-workflow-row">
          <a className="hub-object-name" href={automationLink(null, { workflow: workflow.id })}>
            <strong>{workflow.name}</strong>
            {workflow.tags?.length > 0 && <small>{workflow.tags.join(' · ')}</small>}
          </a>
          <Status value={workflow.state} />
          <span className="hub-workflow-execution">
            {workflow.latestExecution ? <>
              <a className="hub-latest-link" href={automationLink(null, { workflow: workflow.id, execution: workflow.latestExecution.id })}
                aria-label={`Latest execution ${workflow.latestExecution.id}: ${label(workflow.latestExecution.status)}`}>
                <Status value={workflow.latestExecution.status} /><Icon name="arrow" />
              </a>
              <small><Timestamp value={workflow.latestExecution.stoppedAt || workflow.latestExecution.startedAt} /></small>
              {(!isCurrent || workflow.latestExecutionState === 'partial') && <small>Last known</small>}
            </> : <small>{workflow.latestExecutionState === 'absent' ? 'No execution observed' : 'Execution status unavailable'}</small>}
          </span>
        </div>
      </li>)}
    </ul>
    {observedAt && <p className="hub-snapshot-stamp">{isCurrent ? 'Observed' : 'Last successful observation'} <Timestamp value={observedAt} /></p>}
  </div>;
}

export default function Workflows({ api, resource, workflowId, executionId }) {
  const { data, loading, error, refresh } = resource;
  const [query, setQuery] = useState('');
  const [purpose, setPurpose] = useState('');
  const [snapshot, setSnapshot] = useState(null);
  const [polling, setPolling] = useState(false);
  const [pollError, setPollError] = useState('');
  const current = snapshot ?? data;
  const connection = current?.connection;
  const workflows = current?.workflows ?? [];
  const tags = [...new Set(workflows.flatMap(workflow => workflow.tags ?? []))].sort((left, right) => left.localeCompare(right));
  const currentPurpose = tags.includes(purpose) ? purpose : '';
  const term = query.trim().toLowerCase();
  const filtered = workflows.filter(workflow => workflow.name.toLowerCase().includes(term) &&
    (!currentPurpose || workflow.tags?.includes(currentPurpose)));
  const ready = connection?.state === 'ready';

  async function observe() {
    setPollError('');
    setPolling(true);
    try {
      setSnapshot(await api('/api/n8n/refresh', { method: 'POST' }));
    } catch (error) {
      setPollError(error.message);
    } finally {
      setPolling(false);
    }
  }

  return <section className="hub-auto-section" aria-label="n8n workflows">
    {workflowId ? <WorkflowDetail key={`${connection?.instanceId ?? ''}:${workflowId}`} id={workflowId} executionId={executionId} api={api}
      close={() => { window.location.hash = automationLink(); }} onChanged={() => {
      setSnapshot(null);
      refresh();
    }} /> : <>
      <div className="hub-section-heading">
        <div><h2>Workflow inventory</h2>
          <p>Publication and execution are reported separately</p></div>
        {connection?.state !== 'unconfigured' && <button className="hub-button" disabled={loading || polling} onClick={observe}>
          <Icon name="refresh" /> {polling ? 'Refreshing n8n…' : 'Refresh n8n'}
        </button>}
      </div>
      {pollError && <Failure error={pollError} retry={observe} />}
      {error && !snapshot && <Failure error={error} retry={refresh} />}
      {loading && !current && <Loading>Reading workflow inventory…</Loading>}
      {connection && <div className="hub-connection-line">
        <span className="hub-connection-name">n8n connection</span>
        <Status value={connection.state === 'ready' ? 'online' : connection.state}>
          {ready ? 'Connected' : connection.state === 'unconfigured' ? 'Not configured' : label(connection.state)}
        </Status>
        {!ready && current.observedAt && <span>Showing the last successful observation</span>}
        {connection.reason && !ready && <span>{label(connection.reason)}</span>}
      </div>}
      {workflows.length > 0 && <>
        <div className="hub-list-tools">
          <label className="hub-search"><Icon name="search" />
            <input type="search" aria-label="Search workflows" placeholder="Search workflows" value={query} onChange={event => setQuery(event.target.value)} />
          </label>
          {tags.length > 0 && <label className="hub-purpose">Purpose
            <select value={currentPurpose} onChange={event => setPurpose(event.target.value)}>
              <option value="">All purposes</option>
              {tags.map(tag => <option value={tag} key={tag}>{tag}</option>)}
            </select>
          </label>}
          <span role="status">{filtered.length} {filtered.length === 1 ? 'workflow' : 'workflows'}{(term || currentPurpose) && ` of ${workflows.length}`}</span>
        </div>
        {filtered.length > 0 ? (
          <WorkflowList workflows={filtered} observedAt={current.observedAt} isCurrent={ready} />
        ) : <Empty title="No matching workflows" action={<button className="hub-button" onClick={() => { setQuery(''); setPurpose(''); }}>Clear filters</button>}>
          Try a different workflow name or purpose.
        </Empty>}
      </>}
      {current && workflows.length === 0 && (connection.state === 'unconfigured'
        ? <Empty title="Connect your n8n workspace"
          action={<a className="hub-button" href={automationLink('authoring')}>Open requests <Icon name="arrow" /></a>}>
          Set <code>HUB_N8N_URL</code> and <code>HUB_N8N_API_KEY</code> in the Hub’s launch environment, then reopen the Hub.
        </Empty>
        : ready ? <Empty title="No workflows visible"
          action={safeLink(connection.baseUrl) && <a href={safeLink(connection.baseUrl)} target="_blank" rel="noreferrer" className="hub-button"><Icon name="external" /> Open n8n</a>}>
          Create a workflow in n8n or check that the connected API key can read your workflows.
        </Empty> : <Empty title="Workflow inventory unavailable">Check the n8n connection, then refresh the inventory.</Empty>)}
    </>}
  </section>;
}
