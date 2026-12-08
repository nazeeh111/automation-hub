import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { api, configuration, fault, installedAPI, mcpTool, mcpTools, withMCP } from './client.mjs';
import { CommandBook, commandIntent } from './commands.mjs';
import { execution, graph, id, redact, result, schedules, version, workflow } from './projection.mjs';
import { upcoming } from './schedule.mjs';

const POLL_MS = 15_000;
const MCP_CHECK_MS = 60_000;
const LIMIT = 100;
const services = new Map();
const observed = () => new Date().toISOString();
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const workflowPath = workflowId => `/workflows/${workflowId}`;
const runPath = executionId => `/executions/${executionId}`;
const queryPath = (path, query) => `${path}?${new URLSearchParams(query)}`;
const manualTrigger = 'n8n-nodes-base.manualTrigger';
const scheduleTrigger = 'n8n-nodes-base.scheduleTrigger';

async function pages(config, path, query, maxPages) {
  const data = [];
  const cursors = new Set();
  let cursor;
  for (let page = 0; page < maxPages; page++) {
    const response = await api(config, queryPath(path, { ...query, limit: String(LIMIT), ...(cursor ? { cursor } : {}) }));
    if (!Array.isArray(response?.data) || (response.nextCursor != null && (typeof response.nextCursor !== 'string' || response.nextCursor.length > 8192))) {
      throw fault('N8N_RESPONSE', 'n8n did not return a valid paginated collection.');
    }
    data.push(...response.data);
    cursor = response.nextCursor;
    if (!cursor) return { data, coverage: 'complete' };
    if (cursors.has(cursor)) throw fault('N8N_RESPONSE', 'n8n repeated a pagination cursor.');
    cursors.add(cursor);
  }
  return { data, coverage: 'partial' };
}

function supportsRunSchema(schema) {
  return Boolean(schema?.properties?.workflowId && schema.properties?.executionMode && schema.properties?.triggerNodeName);
}

const cap = (state, list, source = null) => ({ state, [list]: [], source });
const unavailable = list => cap('unavailable', list);
const canRetry = status => ['error', 'crashed', 'canceled'].includes(status);
const canStop = status => ['running', 'waiting', 'new', 'queued'].includes(status);

class Provider {
  constructor(config, configurationError, directory) {
    this.config = config;
    this.directory = directory;
    this.connection = { state: configurationError ? 'unavailable' : config?.apiKey ? 'connecting' : 'unconfigured',
      baseUrl: config?.baseUrl ?? null, instanceId: config?.instanceId ?? null,
      reason: configurationError ?? (config && !config.apiKey ? 'N8N_API_KEY' : null) };
    this.capabilities = { api: cap(config?.apiKey ? 'unverified' : 'unconfigured', 'operations'),
      mcp: cap(config?.mcpToken ? 'unverified' : 'unconfigured', 'tools') };
    this.workflows = new Map();
    this.runs = new Map();
    this.scheduleIds = [];
    this.actions = new Set();
    this.coverage = { workflows: 'unavailable', executions: 'unavailable' };
    this.observedAt = null;
  }

  snapshot() {
    const workflows = [...this.workflows.values()].map(item => this.connection.state === 'ready'
      ? item : { ...item, controls: [], latestExecutionState: 'unavailable' });
    return { connection: this.connection, capabilities: this.capabilities, workflows,
      coverage: this.coverage, observedAt: this.observedAt };
  }

  async mcpCapabilities() {
    if (!this.config?.mcpToken) return { capabilities: cap('unconfigured', 'tools'), eligible: new Set(), runnable: false };
    if (this.mcpChecked?.until > Date.now()) return this.mcpChecked.value;
    try {
      const value = await withMCP(this.config, async rpc => {
        const tools = await mcpTools(rpc);
        const eligible = new Set();
        if (tools.has('search_workflows')) {
          const search = await mcpTool(rpc, 'search_workflows', { limit: 200 }).catch(() => null);
          for (const item of Array.isArray(search?.data) ? search.data : []) {
            if (id(item.id) && item.availableInMCP === true) eligible.add(item.id);
          }
        }
        return { capabilities: { state: 'ready', tools: [...tools.keys()].sort(), source: 'tools/list' }, eligible,
          runnable: tools.has('get_workflow_details') && supportsRunSchema(tools.get('execute_workflow')) };
      });
      this.mcpChecked = { value, until: Date.now() + MCP_CHECK_MS };
      return value;
    } catch {
      return { capabilities: unavailable('tools'), eligible: new Set(), runnable: false };
    }
  }

  apiOperation(operation) {
    return this.capabilities.api.state === 'ready' && this.capabilities.api.operations.includes(operation);
  }

  publicationAction(action) {
    const candidates = action === 'publish' ? ['publishWorkflow', 'activateWorkflow'] : ['unpublishWorkflow', 'deactivateWorkflow'];
    const installed = candidates.find(operation => this.apiOperation(operation));
    return { publishWorkflow: 'publish', activateWorkflow: 'activate', unpublishWorkflow: 'unpublish', deactivateWorkflow: 'deactivate' }[installed];
  }

  withWorkflowControls(value, raw, hasInputlessTrigger) {
    value.revision = workflowFingerprint(value);
    if (!this.config.controls || value.archived || value.active === null || this.connection.state !== 'ready') return value;
    if (value.versionId && (!value.active || value.versionId !== value.activeVersionId) && this.publicationAction('publish')) value.controls.push('publish');
    if (value.active && value.activeVersionId && this.publicationAction('unpublish')) value.controls.push('unpublish');
    if (hasInputlessTrigger && this.mcpRunnable && (raw.settings?.availableInMCP === true || this.mcpEligible.has(value.id))) {
      value.controls.push('run');
    }
    return value;
  }

  withRunControls(value) {
    value.revision = runFingerprint(value);
    if (!this.config.controls || this.connection.state !== 'ready') return value;
    if (canStop(value.status) && this.apiOperation('stopExecution')) value.controls.push('stop');
    if (canRetry(value.status) && !value.retrySuccessId && this.apiOperation('retryExecution')) value.controls.push('retry');
    return value;
  }

  checkedWorkflow(raw, workflowId) {
    if (raw?.id !== workflowId) throw fault('N8N_IDENTITY', 'n8n returned a different workflow.');
    return raw;
  }

  checkedRun(raw, workflowId, executionId) {
    const value = execution(raw);
    if (value.id !== executionId || value.workflowId !== workflowId) {
      throw fault('N8N_NOT_FOUND', 'The execution does not belong to this n8n workflow.', 404);
    }
    return this.withRunControls(value);
  }

  emit(event) {
    if (this.closed || !this.listener) return;
    const instanceId = this.config?.instanceId;
    this.listener(redact({ ...event, instanceId, key: `${instanceId}:${event.key}` }, this.config ?? {}));
  }

  refresh() {
    if (!this.config?.apiKey || this.closed) return Promise.resolve(this.snapshot());
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.readSnapshot().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async readSnapshot() {
    const checks = Promise.all([
      installedAPI(this.config).catch(() => unavailable('operations')),
      this.mcpCapabilities(),
      pages(this.config, '/executions', { includeData: 'false' }, 5).catch(() => null),
      pages(this.config, '/workflows', { excludePinnedData: 'true' }, 20),
    ]);
    try {
      const [installed, mcp, executions, list] = await checks;
      if (this.closed) return this.snapshot();
      this.capabilities = { api: installed, mcp: mcp.capabilities };
      this.mcpRunnable = mcp.runnable;
      this.mcpEligible = mcp.eligible;
      const previousConnection = this.connection.state;
      this.connection = { ...this.connection, state: 'ready', reason: null };
      const oldWorkflows = this.workflows;
      const oldRuns = this.runs;
      const runs = executions?.data.map(raw => this.withRunControls(execution(raw))) ?? [];
      const latestByWorkflow = new Map();
      for (const run of runs) if (!latestByWorkflow.has(run.workflowId)) latestByWorkflow.set(run.workflowId, run);
      const workflows = new Map(list.data.map(raw => {
        const value = this.withWorkflowControls(workflow(raw, this.config), raw, inputless(raw).length > 0);
        value.latestExecution = latestByWorkflow.get(value.id) ??
          (executions?.coverage === 'complete' ? null : oldWorkflows.get(value.id)?.latestExecution ?? null);
        value.latestExecutionState = latestByWorkflow.has(value.id) ? 'observed'
          : executions?.coverage === 'complete' ? 'absent' : executions?.coverage ?? 'unavailable';
        return [value.id, value];
      }));
      if (list.coverage === 'partial') {
        for (const [workflowId, value] of oldWorkflows) {
          if (workflows.size >= 4000) break;
          if (!workflows.has(workflowId)) workflows.set(workflowId, { ...value, controls: [], latestExecutionState: 'partial' });
        }
      }
      this.workflows = workflows;
      this.scheduleIds = list.data.filter(raw => raw.active && !raw.isArchived &&
        (!Array.isArray(raw.nodes) || raw.activeVersionId !== raw.versionId ||
          raw.nodes.some(node => /^(n8n-nodes-base\.)?(scheduleTrigger|cron|interval)$/.test(node?.type))))
        .map(raw => raw.id);
      this.coverage = { workflows: list.coverage, executions: executions?.coverage ?? 'unavailable' };
      this.observedAt = observed();
      if (previousConnection !== 'ready') this.emit({ key: `connection:ready:${this.observedAt}`, type: 'connection', status: 'available' });
      for (const [workflowId, value] of workflows) {
        const before = oldWorkflows.get(workflowId);
        if (!before || workflowFingerprint(before) !== workflowFingerprint(value)) {
          this.emit({ key: `workflow:${workflowId}:${workflowFingerprint(value)}`, type: 'workflow',
            status: before ? 'changed' : 'created', workflowId });
        }
      }
      if (list.coverage === 'complete') {
        for (const workflowId of oldWorkflows.keys()) {
          if (!workflows.has(workflowId)) this.emit({ key: `workflow:${workflowId}:missing:${this.observedAt}`, type: 'workflow', status: 'offline', workflowId });
        }
      }
      for (const run of runs) {
        if (!workflows.has(run.workflowId)) continue;
        const before = oldRuns.get(run.id);
        if (!before || runFingerprint(before) !== runFingerprint(run)) {
          this.emit({ key: `run:${run.id}:${runFingerprint(run)}`, type: 'execution',
            status: run.status === 'crashed' ? 'failed' : run.status, workflowId: run.workflowId, executionId: run.id });
        }
        oldRuns.delete(run.id);
        oldRuns.set(run.id, run);
      }
      while (oldRuns.size > 2000) oldRuns.delete(oldRuns.keys().next().value);
    } catch (error) {
      if (!this.closed) {
        const firstFailure = this.connection.state !== 'unavailable';
        this.connection = { ...this.connection, state: 'unavailable', reason: error.code ?? 'N8N_UNAVAILABLE' };
        if (firstFailure) this.emit({ key: `connection:unavailable:${observed()}`, type: 'connection', status: 'offline' });
      }
    }
    return this.snapshot();
  }

  requireAPI() {
    if (!this.config?.apiKey) throw fault('N8N_API_KEY', 'Configure an n8n Public API key.');
  }

  rawWorkflow(workflowId) {
    return api(this.config, `${workflowPath(workflowId)}?excludePinnedData=true`).then(raw => this.checkedWorkflow(raw, workflowId));
  }

  async versions(workflowId) {
    if (!this.apiOperation('getWorkflowHistory') && this.capabilities.api.state === 'ready') return null;
    return pages(this.config, `${workflowPath(workflowId)}/history`, {}, 2).catch(() => null);
  }

  async rawVersion(workflowId, versionId) {
    const path = workflowPath(workflowId);
    const raw = await api(this.config, `${path}/versions/${versionId}`).catch(error => {
      if (error.status === 404) return api(this.config, `${path}/${versionId}`);
      throw error;
    });
    const metadata = version(raw, workflowId);
    if (metadata.versionId !== versionId) throw fault('N8N_IDENTITY', 'n8n returned a different workflow version.');
    return raw;
  }

  async n8nSchedules(raw, value) {
    const versionId = value.active ? value.activeVersionId : value.versionId;
    const active = value.archived ? false : value.active;
    let definition = raw;
    if (active && versionId && versionId !== value.versionId) {
      definition = raw.activeVersion?.versionId === versionId && Array.isArray(raw.activeVersion.nodes) ? raw.activeVersion
        : await this.rawVersion(value.id, versionId).catch(() => null);
    } else if (active && value.versionId && !versionId) {
      // Modern workflow data with no live version ID does not prove the
      // current saved graph is the one supplying live triggers.
      definition = null;
    }
    return schedules(definition, { active, versionId, timezoneFallback: definition === raw ? this.config.timezone : null });
  }

  async detail(workflowId) {
    this.requireAPI();
    const [raw, executions, versions] = await Promise.all([
      this.rawWorkflow(workflowId),
      pages(this.config, '/executions', { workflowId, includeData: 'false' }, 2).catch(() => null),
      this.versions(workflowId),
    ]);
    const value = this.withWorkflowControls(workflow(raw, this.config), raw, inputless(raw).length > 0);
    const runs = (executions?.data ?? []).map(rawRun => this.checkedRun(rawRun, workflowId, execution(rawRun).id));
    value.latestExecution = runs[0] ?? null;
    value.latestExecutionState = runs.length ? 'observed' : executions?.coverage === 'complete' ? 'absent' : executions?.coverage ?? 'unavailable';
    const projected = await this.n8nSchedules(raw, value);
    projected.upcoming = this.projectSchedule(projected, value);
    return { workflow: value, graph: graph(raw), schedules: projected, executions: runs,
      versions: (versions?.data ?? []).map(row => version(row, workflowId)), observedAt: observed(),
      coverage: { executions: executions?.coverage ?? 'unavailable', versions: versions?.coverage ?? 'unavailable' } };
  }

  async versionDetail(workflowId, versionId) {
    this.requireAPI();
    const raw = await this.rawVersion(workflowId, versionId);
    return { ...version(raw, workflowId), graph: graph(raw),
      schedules: schedules(raw, { active: null, versionId, timezoneFallback: null }) };
  }

  async runDetail(workflowId, executionId) {
    this.requireAPI();
    const path = runPath(executionId);
    const raw = await api(this.config, `${path}?includeData=true`).catch(error => {
      if (['N8N_LIMIT', 'N8N_AUTH', 'N8N_RESPONSE'].includes(error.code)) return api(this.config, `${path}?includeData=false`);
      throw error;
    });
    return { execution: this.checkedRun(raw, workflowId, executionId), result: result(raw), graph: graph(raw.workflowData),
      url: `${this.config.baseUrl}/workflow/${workflowId}/executions/${executionId}` };
  }

  projectSchedule(schedule, value, horizon) {
    return upcoming(schedule, value, { ...horizon, stableJitter: this.config.scheduleVersion === '2.49.8' });
  }

  async upcoming(query = new URLSearchParams()) {
    const fromValue = query.get('from');
    const toValue = query.get('to');
    const limitValue = query.get('limit') ?? '30';
    const from = fromValue === null ? Date.now() : Date.parse(fromValue);
    const to = toValue === null ? from + 31 * 86400000 : Date.parse(toValue);
    const limit = Number(limitValue);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 366 * 86400000 ||
        !/^[1-9]\d{0,2}$/.test(limitValue) || limit > 200) {
      throw fault('N8N_SCHEDULE_RANGE', 'Use a valid schedule range up to 366 days and a limit from 1 to 200.', 400);
    }
    if (!this.observedAt && this.config?.apiKey) await this.refresh();
    const observedAt = this.observedAt;
    if (this.connection.state !== 'ready') return { state: 'unavailable', entries: [], observedAt };
    const ids = this.scheduleIds.slice(0, 60);
    let partial = ids.length < this.scheduleIds.length || this.coverage.workflows !== 'complete';
    const entries = [];
    for (let offset = 0; offset < ids.length; offset += 5) {
      const batch = await Promise.all(ids.slice(offset, offset + 5).map(async workflowId => {
        try {
          const raw = await this.rawWorkflow(workflowId);
          const value = workflow(raw, this.config);
          return this.projectSchedule(await this.n8nSchedules(raw, value), value, { from, to, limit });
        } catch { return { state: 'unavailable', entries: [] }; }
      }));
      for (const projection of batch) {
        partial ||= projection.state === 'unavailable' || projection.state === 'partial';
        entries.push(...projection.entries);
      }
    }
    return { state: partial ? 'partial' : 'projected', entries: entries.sort((a, b) => a.start.localeCompare(b.start)).slice(0, limit),
      observedAt };
  }

  async action(workflowId, executionId, action, body) {
    if (body?.confirmed !== true) throw fault('N8N_CONFIRM', 'Confirm the n8n action explicitly.', 400);
    if (!this.config) this.requireAPI();
    const nonIdempotent = action === 'run' || action === 'retry';
    const command = nonIdempotent ? commandIntent(this.config.instanceId, action, workflowId, executionId, body) : null;
    if (command) {
      this.commandBook ??= new CommandBook(this.directory);
      const saved = this.commandBook.read(command);
      if (saved) return saved;
    }
    this.requireAPI();
    if (!this.config.controls) throw fault('N8N_READ_ONLY', 'n8n controls are disabled by the Hub operator.');
    if (this.actions.has(workflowId)) throw fault('N8N_BUSY', 'Another n8n control is in progress for this workflow.');
    this.actions.add(workflowId);
    try {
      await this.refresh();
      if (this.connection.state !== 'ready') throw fault('N8N_UNAVAILABLE', 'Wait for a successful n8n observation before using controls.');
      const raw = await this.rawWorkflow(workflowId);
      const value = workflow(raw, this.config);
      if (value.archived || value.active === null) throw fault('N8N_STATE', 'This workflow does not currently support that control.');
      if (executionId) {
        const current = this.checkedRun(await api(this.config, `${runPath(executionId)}?includeData=false`), workflowId, executionId);
        if (!current.controls.includes(action)) throw fault('N8N_STATE', 'This execution does not currently support that control.');
        if (action === 'retry') {
          this.checkRevision(command, current.revision);
          return await this.dispatch(command, async () => {
            const retry = execution(await api(this.config, `${runPath(executionId)}/retry`, { method: 'POST', body: { loadWorkflow: false } }));
            if (retry.workflowId !== workflowId || retry.id === executionId) throw fault('N8N_IDENTITY', 'n8n did not return a matching retry execution.');
            return retry.id;
          });
        } else await api(this.config, `${runPath(executionId)}/stop`, { method: 'POST' });
      } else if (action === 'run') {
        this.checkRevision(command, workflowFingerprint(value));
        return await this.executeWorkflow(raw, value, command);
      } else {
        const endpoint = this.publicationAction(action);
        const expectedVersion = action === 'publish' ? value.versionId : value.activeVersionId;
        if (!id(body.versionId)) throw fault('N8N_VERSION', 'Confirm the exact reviewed n8n version.', 400);
        if (!endpoint || !expectedVersion || (action === 'unpublish' && !value.active) ||
            (action === 'publish' && value.active && value.activeVersionId === value.versionId)) {
          throw fault('N8N_STATE', 'This workflow does not currently support that publication control.');
        }
        if (body.versionId !== expectedVersion) {
          throw fault('N8N_VERSION', 'The selected version is no longer the version eligible for that publication control.');
        }
        await api(this.config, `${workflowPath(workflowId)}/${endpoint}`, {
          method: 'POST', ...(action === 'publish' ? { body: { versionId: expectedVersion } } : {}),
        });
      }
      const accepted = { action, workflowId, executionId, status: 'accepted' };
      this.emit({ ...accepted, key: `control:${workflowId}:${action}:${executionId ?? observed()}`, type: 'control', status: 'started' });
      await this.refresh();
      return accepted;
    } finally {
      this.actions.delete(workflowId);
    }
  }

  checkRevision(command, revision) {
    if (command.revision !== revision) throw fault('N8N_VERSION', 'This n8n record changed. Review the refreshed revision before confirming a new command.');
  }

  async dispatch(command, send) {
    const saved = this.commandBook.reserve(command);
    if (saved) return saved;
    let executionId;
    try {
      executionId = await send();
    } catch {
      const receipt = this.commandBook.finish(command, 'needs_reconciliation');
      this.emit({ key: `command:${command.commandId}:uncertain`, type: 'control', status: 'uncertain', workflowId: command.workflowId });
      return receipt;
    }
    const receipt = this.commandBook.finish(command, 'accepted', executionId);
    this.emit({ ...receipt, key: `command:${command.commandId}`, type: 'control', status: 'started' });
    void this.refresh();
    return receipt;
  }

  async executeWorkflow(raw, value, command) {
    const executionMode = command.mode;
    if (executionMode === 'production' && !value.active) throw fault('N8N_STATE', 'Publish this workflow before requesting a production run.');
    return withMCP(this.config, async rpc => {
      const tools = await mcpTools(rpc);
      if (!supportsRunSchema(tools.get('execute_workflow')) || !tools.has('get_workflow_details')) {
        throw fault('N8N_MCP', 'The installed n8n instance has no supported native run tool.');
      }
      const details = await mcpTool(rpc, 'get_workflow_details', { workflowId: value.id });
      if (details?.workflow?.id !== value.id || details.workflow.canExecute !== true) {
        throw fault('N8N_MCP_ACCESS', 'Native MCP execution is not available for this workflow.');
      }
      let definition = raw;
      if (executionMode === 'production' && value.activeVersionId !== value.versionId) {
        definition = value.activeVersionId && await this.rawVersion(value.id, value.activeVersionId);
      }
      const eligible = inputless(definition).filter(node => executionMode === 'manual' || node.type !== manualTrigger);
      const chosen = command.trigger === null && eligible.length === 1 ? eligible[0]
        : eligible.find(node => node.name === command.trigger);
      if (!chosen) throw fault('N8N_RUN_TRIGGER', 'Select a supported inputless n8n trigger.');
      if (details.workflow.versionId !== value.versionId || (executionMode === 'production' &&
          details.workflow.activeVersionId !== value.activeVersionId)) this.checkRevision(command, null);
      return this.dispatch(command, async () => {
        const started = await mcpTool(rpc, 'execute_workflow', { workflowId: value.id, executionMode, triggerNodeName: chosen.name });
        const executionId = id(started?.executionId);
        if (started?.status !== 'started' || !executionId) throw fault('N8N_RUN_DECLINED', 'n8n did not report a started execution.');
        return executionId;
      });
    });
  }
}

function inputless(row) {
  return Array.isArray(row?.nodes) ? row.nodes.filter(node =>
    node.disabled !== true && (node.type === manualTrigger || node.type === scheduleTrigger) &&
    typeof node.name === 'string' && node.name.length <= 250) : [];
}

const workflowFingerprint = row => hash([row.name, row.state, row.versionId, row.activeVersionId, row.updatedAt]);
const runFingerprint = row => hash([row.status, row.startedAt, row.stoppedAt, row.waitTill, row.retrySuccessId]);

function service(directory) {
  const key = resolve(directory);
  if (!services.has(key)) {
    let config;
    let configurationError;
    try { config = configuration(process.env); } catch (error) { configurationError = error.code; }
    services.set(key, new Provider(config, configurationError, key));
  }
  return services.get(key);
}

export function startObserver({ directory, emit }) {
  const provider = service(directory);
  provider.listener = emit;
  const tick = () => { void provider.refresh(); };
  const timer = provider.config?.apiKey ? setInterval(tick, POLL_MS) : null;
  timer?.unref();
  tick();
  return async () => {
    clearInterval(timer);
    provider.closed = true;
    await provider.refreshing;
    provider.commandBook?.close();
    if (services.get(resolve(directory)) === provider) services.delete(resolve(directory));
  };
}

export async function n8nRoute({ method, path, body, directory, query, emit, role }) {
  if (path !== '/api/n8n' && !path.startsWith('/api/n8n/')) return undefined;
  if (role && role !== 'ui') throw fault('N8N_HUB_ACCESS', 'Use the private Hub interface for n8n operations.', 403);
  const provider = service(directory);
  provider.listener ??= emit;
  let value;
  const parts = path.split('/').slice(3);
  const [section, workflowId, child, childId, executionActions, executionAction] = parts;
  if (method === 'GET' && !parts.length) value = provider.snapshot();
  else if (method === 'GET' && parts.length === 1 && section === 'upcoming') value = await provider.upcoming(query);
  else if (method === 'POST' && parts.length === 1 && section === 'refresh') value = await provider.refresh();
  else if (section === 'workflows' && id(workflowId)) {
    if (method === 'GET' && parts.length === 2) value = await provider.detail(workflowId);
    if (method === 'GET' && parts.length === 4 && id(childId)) {
      if (child === 'versions') value = await provider.versionDetail(workflowId, childId);
      if (child === 'executions') value = await provider.runDetail(workflowId, childId);
    }
    if (method === 'POST' && parts.length === 4 && child === 'actions' && ['publish', 'unpublish', 'run'].includes(childId)) {
      value = await provider.action(workflowId, null, childId, body);
    }
    if (method === 'POST' && parts.length === 6 && child === 'executions' && id(childId) &&
        executionActions === 'actions' && ['stop', 'retry'].includes(executionAction)) {
      value = await provider.action(workflowId, childId, executionAction, body);
    }
  }
  return redact(value, provider.config ?? {});
}
