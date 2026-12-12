import React, { useEffect, useRef, useState } from 'react';
import { Failure, label, Loading, safeLink, Status, Timestamp, useResource } from '../ui/AutomationParts.jsx';
import Icon from '../ui/Icon.jsx';
import { automationLink } from '../ui/routes.mjs';
import ObsidianSetup from '../knowledge/ObsidianSetup.jsx';
import AgentConnection from './AgentConnection.jsx';
import AuthorProviders from './AuthorProviders.jsx';
import BackupGuide from './BackupGuide.jsx';
import CloudSetup from './CloudSetup.jsx';
import ConnectN8n from './ConnectN8n.jsx';
import McpConnection from './McpConnection.jsx';
import ManagedKey from './ManagedKey.jsx';
import DeploymentDiagnostics from './DeploymentDiagnostics.jsx';
import ReportingSetup from './ReportingSetup.jsx';
import { readScopeOperations, readScopes } from './scopes.mjs';
import StudioSetup from './StudioSetup.jsx';

const connectionStates = {
  unconfigured: 'Not configured', connecting: 'Connecting', ready: 'Connected', unavailable: 'Unavailable',
};

const connectionHelp = {
  N8N_API_KEY: 'The workspace URL is set. Add a Public API read key for that instance.',
  N8N_AUTH: 'n8n denied the inventory read. Check that the Public API key belongs to this instance, has not expired, and grants the required read scopes.',
  N8N_CREDENTIAL: 'A configured n8n credential is malformed. Check the Public API key and, if configured, the separate MCP token in the private settings.',
  N8N_INSTANCE: 'Check the optional instance identifier in the private settings.',
  N8N_URL: 'Check the n8n base URL. Use HTTPS or HTTP on loopback, and include any installation subpath.',
  N8N_NOT_FOUND: 'The Public API endpoint was not found. Check the n8n base URL, installation subpath, and Public API availability.',
  N8N_REDIRECT: 'The Public API redirected the request. Use the final n8n base URL in the private settings.',
  N8N_RATE_LIMIT: 'n8n is rate limiting reads. Wait before checking again.',
  N8N_UNAVAILABLE: 'Check that n8n is running and reachable from the Hub, then refresh.',
};

const workerHelp = {
  missing_policy: 'To install workers, create workers-policy.json (mode 0600) in the private Hub data folder.',
  invalid_policy: 'Check that workers-policy.json is private, valid JSON, and matches the worker policy schema.',
  script_sandbox_required: 'Start local Docker and make sure the pinned worker image is available.',
  chromium_setup_required: 'Install the project’s Chromium browser before using this worker.',
  live_model_disabled: 'Live model calls are disabled. Leave them disabled unless you intend to enable the metered Codex worker.',
  codex_budget_setup_required: 'Review the pinned model, price expiry, and per-item and daily spending limits in the worker setup guide.',
  codex_setup_required: 'Check the configured Codex executable and the dedicated model key file against the worker setup guide.',
  local_only: 'This worker is held on the remote host. Run it on its local Hub.',
};

const apiHelp = {
  ready: 'n8n reported operations visible to the configured key.',
  unverified: 'The installed schema does not verify which operations the key can use.',
  unavailable: 'Operation discovery did not complete. Check the n8n Public API and read scopes, then refresh.',
  unconfigured: 'Configure a Public API read key to discover operations.',
};

const mcpHelp = {
  ready: 'n8n reported its MCP tools. Workflow eligibility is checked separately.',
  unverified: 'The Hub has not verified the configured MCP connection yet.',
  unavailable: 'Check instance-level MCP and the separate MCP token if you intend to use native Run.',
  unconfigured: 'Optional: configure instance-level MCP only if you intend to use native Run.',
};

function ExistingWorkspace({ baseUrl, remote, managedRemote }) {
  return <details className="hub-connect-details">
    <summary>{baseUrl ? 'Review or change private settings' : 'Use an existing n8n workspace'}</summary>
    <ol className="hub-connect-instructions">
      <li>In the intended n8n editor, open <strong>Settings → n8n API</strong>. Use a key with the read scopes listed above.</li>
      <li>In {remote ? <>the private remote service environment (for example <code>{managedRemote ? '/var/lib/automation-hub-remote/service.env' : '/etc/automation-hub-remote/service.env'}</code>)</>
        : <>the private Hub data folder’s <code>service.env</code></>} (mode <code>0600</code>), set <code>HUB_N8N_URL</code> to the n8n base URL, including any installation subpath, and <code>HUB_N8N_API_KEY</code> to the read key. See <code>{remote ? 'hub/remote/service.env.example' : 'engine/service.env.example'}</code>.</li>
      <li>{remote ? 'Restart the remote worker host, then return here over the operator tunnel.'
        : 'Quit Automation Hub and restart it from your Hub checkout. Return here to check the connection.'}</li>
    </ol>
    {!remote && <pre><code>{'bash mac/hub stop\nbash mac/hub open'}</code></pre>}
  </details>;
}

function ConnectionDiagnostics({ data }) {
  const { connection, capabilities, coverage } = data;
  const editor = safeLink(connection.baseUrl);
  const apiState = capabilities?.api?.state;
  const operations = capabilities?.api?.operations ?? [];
  const mcpState = capabilities?.mcp?.state;
  const help = connectionHelp[connection.reason] ?? (connection.state === 'unavailable'
    ? 'Check the n8n base URL and Public API settings, then refresh.' : null);
  return <>
    <div className="hub-evidence-meta">
      <Status value={connection.state === 'ready' ? 'online' : connection.state}>{connectionStates[connection.state]}</Status>
      {data.observedAt && <span>{connection.state === 'ready' ? 'Observed' : 'Last successful observation'} <Timestamp value={data.observedAt} /></span>}
    </div>
    {editor && <div className="hub-connect-address">
      <code>{connection.baseUrl}</code>
      <a className="hub-button" href={editor} target="_blank" rel="noreferrer"><Icon name="external" /> Open n8n editor</a>
    </div>}
    {help && <p>{help}</p>}
    <dl className="hub-connect-diagnostics">
      <div><dt>Public API discovery</dt><dd><strong>{label(apiState)}</strong> · {apiHelp[apiState] ?? 'Operation discovery has not been verified.'}</dd></div>
      <div><dt>Native MCP</dt><dd><strong>{label(mcpState)}</strong> · {mcpHelp[mcpState] ?? 'MCP status has not been verified.'}</dd></div>
      {connection.state === 'ready' && coverage?.executions && <div>
        <dt>Execution inventory</dt>
        <dd><strong>{label(coverage.executions)}</strong>{coverage.executions !== 'complete' && ' · Check execution read permissions in n8n if history is missing.'}</dd>
      </div>}
    </dl>
    {apiState === 'ready' && <details className="hub-connect-details">
      <summary>Observer scope diagnostics</summary>
      <p>Based on the Public API operations n8n reported for the key.</p>
      <dl className="hub-connect-diagnostics">{readScopes.map(scope => <div key={scope}>
        <dt><code>{scope}</code></dt>
        <dd>{operations.includes(readScopeOperations[scope]) ? 'Read operation reported' : 'Read operation not reported. Review this scope in n8n.'}</dd>
      </div>)}</dl>
    </details>}
  </>;
}

function WorkerCatalog({ api }) {
  const { data, error, loading, refresh } = useResource(api, '/api/workers/catalog');
  return <>
    {loading && <Loading>Checking worker setup…</Loading>}
    {error && <Failure error="The Hub couldn’t check the worker catalog." />}
    {!loading && !error && data && <>
      {data.mode === 'fixture' && <p>Showing the fixture catalog.</p>}
      {data.setup === 'ready'
        ? <p>{data.workers.length ? 'Worker policy loaded.' : 'Worker policy loaded. No workers are defined.'}</p>
        : <p>{workerHelp[data.setup] ?? 'Check the worker policy in the private Hub data folder.'}</p>}
      {data.workers.length > 0 && <ul className="hub-connect-diagnostics">
        {data.workers.map(worker => <li key={worker.id}>
          <div className="hub-evidence-meta"><strong>{worker.id}</strong><span>{label(worker.kind)}</span>
            <Status value={worker.setup === 'ready' ? 'online' : worker.setup}>{label(worker.setup)}</Status>
          </div>
          {worker.setup !== 'ready' && <p>{workerHelp[worker.setup] ?? 'Check this definition in the worker policy.'}</p>}
        </li>)}
      </ul>}
    </>}
    <button type="button" className="hub-button" onClick={refresh} disabled={loading}><Icon name="refresh" /> Check worker setup again</button>
  </>;
}

export default function ConnectionSettings({ api, resource }) {
  const { data, error, loading, refresh } = resource;
  const deployment = useResource(api, '/api/deployment');
  const remote = deployment.data?.deployment === 'remote';
  const local = deployment.data?.deployment === 'local';
  const [workerCheck, setWorkerCheck] = useState(false);
  const [observing, setObserving] = useState(false);
  const [observationError, setObservationError] = useState(false);
  const pending = useRef(false);
  useEffect(() => { void refresh(); }, [refresh]);
  const connection = data?.connection;
  const unconfigured = connection?.state === 'unconfigured';
  const managedRemote = remote && deployment.data?.managedSetup === true;
  const managedSetup = (local || managedRemote) && unconfigured && (!connection.baseUrl || /^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(connection.baseUrl));

  async function observe() {
    if (pending.current) return;
    pending.current = true;
    setObserving(true);
    setObservationError(false);
    try {
      await api('/api/n8n/refresh', { method: 'POST' });
      await refresh();
    } catch {
      setObservationError(true);
    } finally {
      pending.current = false;
      setObserving(false);
    }
  }

  return <section className="hub-auto-section" aria-label="Connection settings">
    <header className="hub-desk-heading hub-start-heading">
      <div><h1>Connection settings</h1><p>n8n API keys let the Hub read workflows and publish approved revisions.</p>
        {local && unconfigured && <p><a href={automationLink('authoring', { new: '1' })}>Create with Codex</a> to start a local draft using your ChatGPT sign-in. You can connect n8n later.</p>}</div>
    </header>
    <DeploymentDiagnostics resource={deployment} />
    {managedSetup && <ConnectN8n api={api} onConfigured={refresh} remote={managedRemote} />}
    <section className="hub-connect" aria-label="n8n workspace">
      <div className="hub-connect-heading">
        <span className="hub-connect-mark"><Icon name="workflow" /></span>
        <div><h2>n8n workspace</h2><p>Workflows, versions, and runs come from the connected n8n instance.</p></div>
      </div>
      {loading && !data && <Loading>Reading n8n connection status…</Loading>}
      {error && <Failure error="The Hub couldn’t read the connection status." retry={refresh} />}
      {observationError && <Failure error="The Hub couldn’t refresh the n8n observation." />}
      {connection && !error && <ConnectionDiagnostics data={data} />}
      {connection && !unconfigured && <button type="button" className="hub-button" onClick={observe} disabled={loading || observing}>
        <Icon name="refresh" /> {observing ? 'Refreshing n8n…' : 'Refresh n8n'}
      </button>}
      {(local || managedRemote) && connection && !unconfigured && <ManagedKey api={api} remote={managedRemote} />}
      {local && <CloudSetup />}
      <AgentConnection baseUrl={connection?.baseUrl} managedRemote={managedRemote} gatewayUrl={deployment.data?.hostedMcpUrl} />
      {(local || managedRemote) && <McpConnection remote={managedRemote} api={api} onConfigured={refresh} />}
      <p>Required observer scopes: {readScopes.map((scope, index) => <React.Fragment key={scope}>
        {index > 0 && ', '}<code>{scope}</code>
      </React.Fragment>)}.</p>
      {(local || remote) && <ExistingWorkspace baseUrl={connection?.baseUrl} remote={remote} managedRemote={managedRemote} />}
    </section>
    {(local || managedRemote) && <StudioSetup remote={managedRemote} api={api} />}
    {local && <AuthorProviders api={api} instanceId={connection?.instanceId}
      workflows={(data?.workflows ?? []).filter(workflow => !workflow.archived)} />}
    <section className="hub-connect" aria-label="Worker setup">
      <div className="hub-connect-heading">
        <span className="hub-connect-mark"><Icon name="settings" /></span>
        <div><h2>Worker setup</h2><p>Optional for n8n workflows that call Hub workers.</p></div>
      </div>
      {workerCheck ? <WorkerCatalog api={api} /> : <button type="button" className="hub-button" onClick={() => setWorkerCheck(true)}>
        Check worker setup
      </button>}
      <details className="hub-connect-details">
        <summary>Connect an n8n workflow to workers</summary>
        <p>Install workers from the owner-managed policy. In n8n, use a separate <strong>Header Auth</strong> credential with the <code>Authorization</code> header and <code>Bearer &lt;runtime token&gt;</code> from this Hub’s private <code>runtime.token</code>.</p>
        {remote ? <p>Use this deployment’s worker HTTPS origin and mark remote-approved workers with <code>&quot;placement&quot;: &quot;remote&quot;</code>. Other installed workers are held for local operation. See <code>hub/remote/README.md</code>.</p>
          : <p>Use <code>http://host.docker.internal:&lt;Hub port&gt;</code> for Docker Desktop or <code>http://127.0.0.1:&lt;Hub port&gt;</code> for host n8n. See <code>hub/workers/CONTRACT.md</code> for the policy schema and workflow import steps.</p>}
      </details>
    </section>
    {(local || remote) && <ReportingSetup api={api} remote={remote} />}
    {local && <ObsidianSetup api={api} />}
    <BackupGuide remote={remote} />
  </section>;
}
