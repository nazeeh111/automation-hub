import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { api, configuration, fault, installedAPI, mcpTool, mcpTools, withMCP } from './client.mjs';
import { openObservationCache } from './cache.mjs';
import { CommandBook, commandIntent, singleTrigger } from './commands.mjs';
import { activeRunStatuses, execution, executionGraph, graph, id, redact, result, schedules, version, workflow } from './projection.mjs';
import { upcoming } from './schedule.mjs';
import { hasVerifiedScheduleVersion } from './release.mjs';

const POLL_MS = 15_000;
const MAX_BACKOFF_MS = 120_000;
const RATE_LIMIT_BACKOFF_MS = 60_000;
const MCP_CHECK_MS = 60_000;
const LIMIT = 100;
const RUN_METADATA_LIMIT = 4;
const services = new Map();
const observed = () => new Date().toISOString();
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const workflowPath = workflowId => `/workflows/${workflowId}`;
const runPath = executionId => `/executions/${executionId}`;
const queryPath = (path, query) => `${path}?${new URLSearchParams(query)}`;
const manualTrigger = 'n8n-nodes-base.manualTrigger';
const scheduleTrigger = 'n8n-nodes-base.scheduleTrigger';
const runSources = [...activeRunStatuses, 'recent'];
const runCacheKey = 'run-observations:v1';
const runKey = run => `${run.workflowId}:${run.id}`;
const terminalRunStatuses = new Set(['success', 'error', 'crashed', 'canceled']);

async function pages(config, path, query, maxPages) {
  const data = [];
  const cursors = new Set();
  let cursor;
  for (let page = 0; page < maxPages; page++) {
    const response = await api(config, queryPath(path, { ...query, limit: String(LIMIT), ...(cursor ? { cursor } : {}) }));
    if (!Array.isArray(response?.data) || response.data.length > LIMIT ||
        (response.nextCursor != null && (typeof response.nextCursor !== 'string' || response.nextCursor.length > 8192))) {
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
export const canStop = status => ['running', 'waiting', 'new', 'queued'].includes(status);
const noControls = record => record ? { ...record, controls: [] } : record;
const retainedWorkflow = (row, latestExecutionState = 'unavailable') => ({
  ...noControls(row), latestExecution: noControls(row.latestExecution), latestExecutionState,
});
const cachedReadErrors = new Set(['N8N_API_KEY', 'N8N_UNAVAILABLE', 'N8N_AUTH', 'N8N_LIMIT', 'N8N_RATE_LIMIT', 'N8N_REDIRECT', 'N8N_REMOTE', 'N8N_RESPONSE']);

function detailObservation(saved, key, observedAt = null) {
  if (observedAt) return { observationState: 'observed', observedAt };
  const previous = saved?.observations?.[key];
  const retainedAt = previous ? previous.observedAt
    : saved && (key === 'graph' ? saved.graph : saved.coverage?.[key] === 'complete' || saved.coverage?.[key] === 'partial')
      ? saved.observedAt : null;
  return { observationState: retainedAt ? 'offline' : 'unavailable', observedAt: retainedAt };
}

function mergeDetailCollection(saved, key, sample, idField) {
  const observation = detailObservation(saved, key, sample?.observedAt);
  const data = (sample?.data ?? []).map(row => ({ ...row, ...observation }));
  if (sample?.coverage !== 'complete') {
    const seen = new Set(data.map(row => row[idField]));
    const retained = detailObservation(saved, key);
    for (const row of saved?.[key] ?? []) {
      if (data.length >= LIMIT * 4) break;
      if (!seen.has(row[idField])) {
        data.push({ ...(key === 'executions' ? noControls(row) : row), observationState: 'offline',
          observedAt: row.observedAt ?? retained.observedAt });
      }
    }
  }
  return { data, observation, coverage: sample?.coverage ?? 'unavailable' };
}

async function detailCollection(read, project) {
  try {
    const sample = await read;
    return sample && { ...sample, data: sample.data.map(project), observedAt: observed() };
  } catch {
    return null;
  }
}

class Provider {
  constructor(config, configurationError, directory) {
    this.config = config;
    this.directory = directory;
    this.cache = openObservationCache(directory, config);
    if (config && existsSync(resolve(directory, 'n8n-commands.sqlite'))) this.commandBook = new CommandBook(directory);
    const saved = this.cache?.get('inventory');
    this.connection = { state: configurationError ? 'unavailable' : config?.apiKey ? 'connecting' : 'unconfigured',
      baseUrl: config?.baseUrl ?? null, instanceId: config?.instanceId ?? null,
      reason: configurationError ?? (config && !config.apiKey ? 'N8N_API_KEY' : null) };
    this.capabilities = { api: cap(config?.apiKey ? 'unverified' : 'unconfigured', 'operations'),
      mcp: cap(config?.mcpToken ? 'unverified' : 'unconfigured', 'tools') };
    this.workflows = new Map(saved?.workflows.map(workflow => [workflow.id,
      { ...workflow, url: `${config.baseUrl}/workflow/${workflow.id}` }]));
    this.runs = new Map(saved?.workflows.filter(row => row.latestExecution).map(row => [row.latestExecution.id, row.latestExecution]));
    const savedRuns = this.cache?.get(runCacheKey);
    this.runSources = new Map(runSources.map(name => [name, {
      ...(savedRuns?.[name] ?? { runs: [], observedAt: null, coverage: 'unavailable' }),
      reason: this.connection.reason,
      observationState: savedRuns?.[name] ? 'offline' : 'unavailable',
    }]));
    this.terminalObservations = new Map();
    if (this.supersedeActiveRuns(this.runSources.get('recent'))) this.persistRunObservations();
    this.runMetadata = new Map();
    for (const { runs } of this.runSources.values()) {
      for (const run of runs) {
        if (run.createdAt || run.versionId) this.rememberRunMetadata(run);
      }
    }
    this.sourceRetries = new Map();
    this.detailReads = new Map();
    this.scheduleIds = [];
    this.actions = new Set();
    this.coverage = saved?.coverage ?? { workflows: 'unavailable', executions: 'unavailable' };
    this.observedAt = saved?.observedAt ?? null;
  }

  snapshot() {
    const workflows = [...this.workflows.values()].map(item => this.connection.state === 'ready' ? item : retainedWorkflow(item));
    return { connection: this.connection, capabilities: this.capabilities, workflows,
      unresolved: this.commandBook?.unresolved(this.config.instanceId) ?? [],
      coverage: this.coverage, observedAt: this.observedAt,
      observationState: this.connection.state === 'ready' ? 'observed' : this.observedAt ? 'offline' : 'unavailable' };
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

  withWorkflowControls(value, raw, live) {
    value.revision = workflowFingerprint(value);
    if (!this.config.controls || value.archived || value.active === null || value.publication === 'in_progress' ||
        this.connection.state !== 'ready') return value;
    if (value.versionId && (!value.active || value.versionId !== value.activeVersionId) && this.publicationAction('publish')) value.controls.push('publish');
    if (value.active && value.activeVersionId && this.publicationAction('unpublish')) value.controls.push('unpublish');
    if (this.mcpRunnable && (raw.settings?.availableInMCP === true || this.mcpEligible.has(value.id))) {
      const triggers = runTriggers(raw, value, live);
      if (triggers.manual.length || triggers.production.length) {
        value.controls.push('run');
        value.runTriggers = triggers;
      }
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
      throw fault('N8N_IDENTITY', 'The execution does not belong to this n8n workflow.', 404);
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

  retryAfter(source, error) {
    const previous = this.sourceRetries.get(source);
    const rateLimited = error.code === 'N8N_RATE_LIMIT';
    const minimum = rateLimited ? RATE_LIMIT_BACKOFF_MS : POLL_MS;
    const delay = Math.min(Math.max((previous?.delay ?? 0) * 2, minimum), MAX_BACKOFF_MS);
    const until = Date.now() + delay;
    this.sourceRetries.set(source, { delay, until });
    if (rateLimited) this.rateLimitedUntil = Math.max(this.rateLimitedUntil ?? 0, until);
  }

  canPoll(source) {
    return Date.now() >= Math.max(this.rateLimitedUntil ?? 0, this.sourceRetries.get(source)?.until ?? 0);
  }

  async pollRunSource(name) {
    if (!this.canPoll(name)) {
      if (this.rateLimitedUntil > Date.now() && this.runSources.get(name).observationState === 'observed') {
        this.retainRunSource(name, 'N8N_RATE_LIMIT');
      }
      return null;
    }
    try {
      const recent = name === 'recent';
      const collection = await pages(this.config, '/executions',
        { includeData: 'false', ...(!recent && { status: name }) }, recent ? 5 : 2);
      const matches = recent ? collection.data : collection.data.filter(row =>
        row?.status === name || (name === 'new' && row?.status === 'queued'));
      const mismatched = matches.length !== collection.data.length;
      const runs = matches.map(execution);
      this.sourceRetries.delete(name);
      return { runs, observationState: 'observed', observedAt: observed(),
        coverage: mismatched ? 'partial' : collection.coverage, reason: mismatched ? 'N8N_STATUS_FILTER' : null };
    } catch (error) {
      this.retryAfter(name, error);
      this.retainRunSource(name, error.code ?? 'N8N_UNAVAILABLE');
      return null;
    }
  }

  retainRunSource(name, reason) {
    const previous = this.runSources.get(name);
    this.runSources.set(name, { ...previous, observationState: previous.observedAt ? 'offline' : 'unavailable', reason });
  }

  rememberRunMetadata(run, retryAt = 0) {
    const key = runKey(run);
    const previous = this.runMetadata.get(key);
    this.runMetadata.delete(key);
    this.runMetadata.set(key, { createdAt: run.createdAt ?? previous?.createdAt ?? null,
      versionId: run.versionId ?? previous?.versionId ?? null, status: run.status, retryAt });
    while (this.runMetadata.size > 2000) this.runMetadata.delete(this.runMetadata.keys().next().value);
  }

  async readRunMetadata(samples) {
    if (!this.canPoll('runMetadata')) return;
    const candidates = new Map();
    const now = Date.now();
    for (const group of [samples.slice(0, -1), samples.slice(-1)]) {
      let added = 0;
      for (const run of group.flatMap(sample => sample?.runs ?? [])) {
        const key = runKey(run);
        const metadata = this.runMetadata.get(key);
        if (candidates.has(key) || ((run.createdAt || metadata?.createdAt) && (run.versionId || metadata?.versionId)) ||
            (metadata?.status === run.status && metadata.retryAt > now)) continue;
        candidates.set(key, run);
        if (++added === RUN_METADATA_LIMIT) break;
      }
    }
    const errors = await Promise.all([...candidates.values()].map(async run => {
      try {
        const raw = await api(this.config, `${runPath(run.id)}?includeData=false`);
        const detail = this.checkedRun(raw, run.workflowId, run.id);
        this.rememberRunMetadata({ ...detail, status: run.status }, now + MAX_BACKOFF_MS);
        return null;
      } catch (error) {
        this.rememberRunMetadata(run, now + MAX_BACKOFF_MS);
        return error;
      }
    }));
    const retry = errors.find(error => error?.code === 'N8N_RATE_LIMIT') ??
      errors.find(error => error && error.status !== 404);
    if (retry) this.retryAfter('runMetadata', retry);
    else if (candidates.size) this.sourceRetries.delete('runMetadata');
  }

  saveRunObservations(samples) {
    if (!samples.some(Boolean)) return;
    for (const [index, sample] of samples.entries()) {
      if (!sample) continue;
      const runs = sample.runs.map(run => {
        const metadata = this.runMetadata.get(runKey(run));
        // The inventory already projected the latest run for each workflow.
        if (!run.revision) this.withRunControls(run);
        return { ...run, workflowName: this.workflows.get(run.workflowId)?.name ?? null,
          createdAt: run.createdAt ?? metadata?.createdAt ?? null, versionId: run.versionId ?? metadata?.versionId ?? null };
      });
      this.runSources.set(runSources[index], { ...sample, runs });
    }
    this.supersedeActiveRuns(samples.at(-1) ? this.runSources.get('recent') : null);
    this.persistRunObservations();
  }

  supersedeActiveRuns(observation) {
    if (observation?.observedAt) {
      for (const run of observation.runs) {
        if (!terminalRunStatuses.has(run.status)) continue;
        const key = runKey(run);
        if ((this.terminalObservations.get(key) ?? '') >= observation.observedAt) continue;
        this.terminalObservations.delete(key);
        this.terminalObservations.set(key, observation.observedAt);
      }
      while (this.terminalObservations.size > 2000) this.terminalObservations.delete(this.terminalObservations.keys().next().value);
    }
    if (!this.terminalObservations.size) return false;
    let changed = false;
    for (const name of activeRunStatuses) {
      const sample = this.runSources.get(name);
      if (!sample.observedAt) continue;
      const runs = sample.runs.filter(run => (this.terminalObservations.get(runKey(run)) ?? '') < sample.observedAt);
      if (runs.length !== sample.runs.length) {
        this.runSources.set(name, { ...sample, runs });
        changed = true;
      }
    }
    return changed;
  }

  persistRunObservations() {
    const retained = [...this.runSources].filter(([, sample]) => sample.observedAt);
    this.cache?.set(runCacheKey, Object.fromEntries(retained));
  }

  async runList(query = new URLSearchParams()) {
    const state = query.get('state') ?? 'active';
    const limitValue = query.get('limit') ?? '50';
    const limit = Number(limitValue);
    if (!['active', 'recent'].includes(state) || !/^[1-9]\d{0,2}$/.test(limitValue) || limit > 200) {
      throw fault('N8N_RUN_QUERY', 'Choose active or recent runs and a limit from 1 to 200.', 400);
    }
    const names = state === 'active' ? activeRunStatuses : ['recent'];
    if (this.refreshing && !names.some(name => this.runSources.get(name).observedAt)) await this.refreshing;
    const sources = Object.fromEntries(names.map(name => {
      const { runs, ...source } = this.runSources.get(name);
      return [name, source];
    }));
    const observations = Object.values(sources);
    const fresh = observations.some(source => source.observationState === 'observed');
    const observedAt = observations.map(source => source.observedAt).filter(Boolean).sort().at(-1) ?? null;
    const order = (a, b) => Number(b.observationState === 'observed') - Number(a.observationState === 'observed') ||
      b.observedAt.localeCompare(a.observedAt);
    const unique = new Map();
    for (const name of names) {
      const sample = this.runSources.get(name);
      for (const run of sample.runs) {
        const row = { ...(sample.observationState === 'observed' && this.connection.state === 'ready' ? run : noControls(run)),
          observationState: sample.observationState, observedAt: sample.observedAt };
        if (!unique.has(run.id) || order(row, unique.get(run.id)) < 0) unique.set(run.id, row);
      }
    }
    const runs = [...unique.values()].sort((a, b) => {
      // Within a freshness class, prefer native creation/start times and then IDs.
      const aTime = a.createdAt ?? a.startedAt ?? '';
      const bTime = b.createdAt ?? b.startedAt ?? '';
      return Number(b.observationState === 'observed') - Number(a.observationState === 'observed') ||
        bTime.localeCompare(aTime) || b.id.localeCompare(a.id, 'en', { numeric: true });
    });
    const truncated = runs.length > limit;
    const complete = !truncated && observations.every(source => source.observationState === 'observed' && source.coverage === 'complete');
    return { state, runs: runs.slice(0, limit), observationState: fresh ? 'observed' : observedAt ? 'offline' : 'unavailable',
      observedAt, coverage: complete ? 'complete' : fresh ? 'partial' : 'unavailable', truncated, sources,
      instanceId: this.config?.instanceId ?? null };
  }

  async readSnapshot() {
    const readInventory = this.canPoll('inventory');
    const samplesPromise = Promise.all(runSources.map(name => this.pollRunSource(name)));
    const [installed, mcp, samples, list] = await Promise.all([
      readInventory ? installedAPI(this.config).catch(() => unavailable('operations')) : this.capabilities.api,
      readInventory ? this.mcpCapabilities() : null,
      samplesPromise,
      readInventory ? pages(this.config, '/workflows', { excludePinnedData: 'true' }, 20).catch(error => ({ error })) : null,
    ]);
    if (this.closed) return this.snapshot();
    await this.readRunMetadata(samples);
    if (this.closed) return this.snapshot();
    try {
      if (!list) return this.snapshot();
      if (list.error) {
        this.retryAfter('inventory', list.error);
        throw list.error;
      }
      this.sourceRetries.delete('inventory');
      this.capabilities = { api: installed, mcp: mcp.capabilities };
      this.mcpRunnable = mcp.runnable;
      this.mcpEligible = mcp.eligible;
      const previousConnection = this.connection.state;
      this.connection = { ...this.connection, state: 'ready', reason: null };
      const oldWorkflows = this.workflows;
      const oldRuns = this.runs;
      const executions = samples.at(-1);
      const latestByWorkflow = new Map();
      for (const run of executions?.runs ?? []) {
        if (!latestByWorkflow.has(run.workflowId)) latestByWorkflow.set(run.workflowId, this.withRunControls(run));
      }
      const workflows = new Map(list.data.map(raw => {
        const value = this.withWorkflowControls(workflow(raw, this.config), raw);
        value.latestExecution = latestByWorkflow.get(value.id) ??
          (executions?.coverage === 'complete' ? null : noControls(oldWorkflows.get(value.id)?.latestExecution ?? null));
        value.latestExecutionState = latestByWorkflow.has(value.id) ? 'observed'
          : executions?.coverage === 'complete' ? 'absent' : executions?.coverage ?? 'unavailable';
        return [value.id, value];
      }));
      if (list.coverage === 'partial') {
        for (const [workflowId, value] of oldWorkflows) {
          if (workflows.size >= 4000) break;
          if (!workflows.has(workflowId)) workflows.set(workflowId, retainedWorkflow(value, 'partial'));
        }
      }
      this.workflows = workflows;
      this.scheduleIds = list.data.filter(raw => raw.active && !raw.isArchived &&
        (!Array.isArray(raw.nodes) || raw.activeVersionId !== raw.versionId ||
          raw.nodes.some(node => /^(n8n-nodes-base\.)?(scheduleTrigger|cron|interval)$/.test(node?.type))))
        .map(raw => raw.id);
      this.coverage = { workflows: list.coverage, executions: executions?.coverage ?? 'unavailable' };
      this.observedAt = observed();
      this.cache?.set('inventory', { workflows: [...workflows.values()], coverage: this.coverage, observedAt: this.observedAt });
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
      const currentRuns = new Map(samples.flatMap(sample => sample?.runs ?? []).map(run => [run.id, run]));
      for (const run of currentRuns.values()) {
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
        this.capabilities = { api: unavailable('operations'),
          mcp: this.config.mcpToken ? unavailable('tools') : cap('unconfigured', 'tools') };
        if (firstFailure) this.emit({ key: `connection:unavailable:${observed()}`, type: 'connection', status: 'offline' });
      }
    } finally {
      this.saveRunObservations(samples);
    }
    return this.snapshot();
  }

  requireAPI() {
    if (!this.config?.apiKey) throw fault('N8N_API_KEY', 'Configure an n8n Public API key.');
  }

  projectRecord(key, read, workflowId) {
    if (this.detailReads.has(key)) return this.detailReads.get(key);
    // A control can retire this read and a later caller can already own its key.
    const current = () => this.detailReads.get(key) === pending;
    const pending = Promise.resolve().then(() => this.readRecord(key, read, workflowId, current))
      .finally(() => { if (current()) this.detailReads.delete(key); });
    this.detailReads.set(key, pending);
    return pending;
  }

  async readRecord(key, read, workflowId, current) {
    try {
      if (this.rateLimitedUntil > Date.now()) throw fault('N8N_RATE_LIMIT', 'n8n observation is temporarily rate limited.', 429);
      const value = await read(key.startsWith('workflow:') ? this.cache?.get(key) : null);
      if (!current()) throw fault('N8N_SUPERSEDED', 'The workflow changed during this read. Refresh the snapshot.', 409);
      if (value.execution) this.rememberRunMetadata(value.execution);
      const runs = value.execution ? [value.execution] : value.executions?.filter(run => run.observationState === 'observed');
      const observedAt = value.execution ? value.observedAt : value.observations?.executions?.observedAt;
      if (runs?.length && this.supersedeActiveRuns({ runs, observedAt })) this.persistRunObservations();
      this.sourceRetries.delete('detail');
      const fresh = { ...value, observedAt: value.observedAt ?? observed(), observationState: 'observed' };
      this.cache?.set(key, fresh);
      return fresh;
    } catch (error) {
      if (!current()) throw error;
      if (error.code === 'N8N_RATE_LIMIT' && this.canPoll('detail')) this.retryAfter('detail', error);
      if (error.code === 'N8N_NOT_FOUND') this.cache?.remove(key);
      const saved = cachedReadErrors.has(error.code) && this.cache?.get(key);
      if (!saved) throw error;
      const stale = { ...saved, observationState: 'offline' };
      if (stale.workflow) {
        stale.workflow = { ...retainedWorkflow(stale.workflow), url: `${this.config.baseUrl}/workflow/${workflowId}` };
        const executions = mergeDetailCollection(saved, 'executions', null, 'id');
        const versions = mergeDetailCollection(saved, 'versions', null, 'versionId');
        stale.executions = executions.data;
        stale.versions = versions.data;
        stale.coverage = { executions: executions.coverage, versions: versions.coverage };
        stale.observations = { graph: detailObservation(saved, 'graph'), executions: executions.observation, versions: versions.observation };
      }
      if (stale.execution) {
        stale.execution = noControls(stale.execution);
        stale.url = `${this.config.baseUrl}/workflow/${workflowId}/executions/${stale.execution.id}`;
        stale.graphSource ??= stale.graph ? 'execution' : 'unavailable';
        if (stale.result && !stale.result.evidenceState) {
          stale.result = { ...stale.result, evidenceState: 'unavailable', evidenceReason: 'not_saved', edges: [],
            nodes: stale.result.nodes.map(node => ({ ...node, nodeId: null, startTime: null, executionTime: null, attempts: [] })) };
        }
      }
      if (stale.schedules) stale.schedules = { ...stale.schedules,
        upcoming: { state: 'unavailable', reason: 'offline', entries: [] } };
      return stale;
    }
  }

  rawWorkflow(workflowId) {
    return api(this.config, `${workflowPath(workflowId)}?excludePinnedData=true`).then(raw => this.checkedWorkflow(raw, workflowId));
  }

  async versions(workflowId) {
    if (!this.apiOperation('getWorkflowHistory') && this.capabilities.api.state === 'ready') return null;
    return pages(this.config, `${workflowPath(workflowId)}/history`, {}, 2);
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

  async liveDefinition(raw, value) {
    if (!value.active || value.archived || value.activeVersionId === value.versionId) return raw;
    if (!value.activeVersionId) return null;
    return raw.activeVersion?.versionId === value.activeVersionId && Array.isArray(raw.activeVersion.nodes)
      ? raw.activeVersion : this.rawVersion(value.id, value.activeVersionId).catch(() => null);
  }

  async n8nSchedules(raw, value, live) {
    const versionId = value.active ? value.activeVersionId : value.versionId;
    const active = value.archived ? false : value.active;
    if (value.publication === 'partial') return schedules(null, { active, versionId, timezoneFallback: null });
    let definition = live === undefined ? await this.liveDefinition(raw, value) : live;
    if (definition && definition !== raw && hasVerifiedScheduleVersion(this.config.scheduleVersion)) {
      // These verified n8n releases apply workflow timezone changes to the active graph without publishing draft nodes.
      definition = { ...definition, settings: raw.settings };
      return schedules(definition, { active, versionId, timezoneFallback: this.config.timezone });
    }
    return schedules(definition, { active, versionId, timezoneFallback: definition === raw ? this.config.timezone : null });
  }

  async detail(workflowId, saved) {
    this.requireAPI();
    const [definition, executionSample, versionSample] = await Promise.all([
      this.rawWorkflow(workflowId).then(raw => ({ raw, observedAt: observed() }), error => ({ error })),
      detailCollection(pages(this.config, '/executions', { workflowId, includeData: 'false' }, 2),
        raw => this.checkedRun(raw, workflowId, execution(raw).id)),
      detailCollection(this.versions(workflowId), row => version(row, workflowId)),
    ]);
    if (definition.error && (!saved?.workflow || !cachedReadErrors.has(definition.error.code) || (!executionSample && !versionSample))) {
      throw definition.error;
    }
    const { raw } = definition;
    const value = raw ? workflow(raw, this.config)
      : { ...noControls(saved.workflow), url: `${this.config.baseUrl}/workflow/${workflowId}` };
    const executions = mergeDetailCollection(saved, 'executions', executionSample, 'id');
    const versions = mergeDetailCollection(saved, 'versions', versionSample, 'versionId');
    value.latestExecution = executions.data[0] ?? null;
    value.latestExecutionState = value.latestExecution?.observationState === 'observed' ? 'observed'
      : executions.coverage === 'complete' ? 'absent' : executions.coverage;
    const snapshot = graph(raw);
    const live = raw ? await this.liveDefinition(raw, value) : null;
    if (snapshot) this.withWorkflowControls(value, raw, live);
    const retained = !snapshot && saved?.graph && (!raw || (value.versionId &&
      value.versionId === (saved.graphVersionId ?? saved.workflow?.versionId))) ? saved : null;
    const projected = raw ? await this.n8nSchedules(raw, value, live) : { ...saved.schedules };
    projected.upcoming = raw ? this.projectSchedule(projected, value) : { state: 'unavailable', reason: 'offline', entries: [] };
    return { workflow: value, graph: snapshot ?? retained?.graph ?? null, schedules: projected,
      graphVersionId: snapshot ? value.versionId : retained?.graphVersionId ?? retained?.workflow?.versionId ?? null,
      executions: executions.data, versions: versions.data,
      observedAt: [definition.observedAt, executionSample?.observedAt, versionSample?.observedAt].filter(Boolean).sort().at(-1),
      observations: { graph: detailObservation(retained, 'graph', snapshot ? definition.observedAt : null),
        executions: executions.observation, versions: versions.observation },
      coverage: { executions: executions.coverage, versions: versions.coverage } };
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
    let evidenceReason;
    const raw = await api(this.config, `${path}?includeData=true`).catch(error => {
      evidenceReason = { N8N_LIMIT: 'size_limit', N8N_AUTH: 'access_denied', N8N_RESPONSE: 'invalid_data' }[error.code];
      if (!evidenceReason) throw error;
      return api(this.config, `${path}?includeData=false`);
    });
    const run = this.checkedRun(raw, workflowId, executionId);
    const observedAt = observed();
    const snapshot = executionGraph(raw);
    const evidence = result(raw);
    if (evidenceReason && evidence.evidenceState === 'unavailable') evidence.evidenceReason = evidenceReason;
    return { execution: run, result: evidence, graph: snapshot, graphSource: snapshot ? 'execution' : 'unavailable', observedAt,
      url: `${this.config.baseUrl}/workflow/${workflowId}/executions/${executionId}` };
  }

  projectSchedule(schedule, value, horizon) {
    return upcoming(schedule, value, { ...horizon, stableJitter: hasVerifiedScheduleVersion(this.config.scheduleVersion) });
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
      if (!executionId && value.publication === 'in_progress') throw fault('N8N_STATE', 'Wait for n8n to finish publishing this workflow.');
      if (!executionId && !graph(raw)) throw fault('N8N_STATE', 'The current graph is unavailable. Refresh it before confirming this action.');
      if (executionId) {
        const current = this.checkedRun(await api(this.config, `${runPath(executionId)}?includeData=false`), workflowId, executionId);
        if (!current.controls.includes(action)) throw fault('N8N_STATE', 'This execution does not currently support that control.');
        if (action === 'retry') {
          this.checkRevision(command, current.revision);
          return await this.dispatch(command, async () => {
            const retry = execution(await api(this.config, `${runPath(executionId)}/retry`, {
              method: 'POST', body: { loadWorkflow: false }, idempotencyKey: command.commandId,
            }));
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
      this.detailReads.delete(`workflow:${workflowId}`);
      if (executionId) this.detailReads.delete(`execution:${workflowId}:${executionId}`);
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
      this.emit({ key: `command:${command.commandId}:uncertain`, type: 'control', status: 'uncertain',
        workflowId: command.workflowId, requestId: command.commandId });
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
    const live = executionMode === 'production' ? await this.liveDefinition(raw, value) : null;
    return withRunTool(this.config, raw, value, live, executionMode, command.trigger, (chosen, count, send) =>
      this.dispatch(count === 1 ? singleTrigger(command, chosen) : command, send));
  }
}

async function withRunTool(config, raw, value, live, executionMode, trigger, dispatch) {
  return withMCP(config, async rpc => {
    const tools = await mcpTools(rpc);
    if (!supportsRunSchema(tools.get('execute_workflow')) || !tools.has('get_workflow_details')) {
      throw fault('N8N_MCP', 'The installed n8n instance has no supported native run tool.');
    }
    const details = await mcpTool(rpc, 'get_workflow_details', { workflowId: value.id });
    if (details?.workflow?.id !== value.id || details.workflow.canExecute !== true) {
      throw fault('N8N_MCP_ACCESS', 'Native MCP execution is not available for this workflow.');
    }
    const eligible = runTriggers(raw, value, live)[executionMode];
    const chosen = trigger === null && eligible.length === 1 ? eligible[0]
      : eligible.find(name => name === trigger);
    if (!chosen) throw fault('N8N_RUN_TRIGGER', 'Select a supported inputless n8n trigger.');
    if (details.workflow.versionId !== value.versionId || (executionMode === 'production' &&
        workflow(details.workflow, config).activeVersionId !== value.activeVersionId)) {
      throw fault('N8N_VERSION', 'The selected workflow version changed before execution.');
    }
    return dispatch(chosen, eligible.length, async () => {
      const started = await mcpTool(rpc, 'execute_workflow', { workflowId: value.id, executionMode, triggerNodeName: chosen });
      const executionId = id(started?.executionId);
      if (started?.status !== 'started' || !executionId) throw fault('N8N_RUN_DECLINED', 'n8n did not report a started execution.');
      return executionId;
    });
  });
}

// The controls use the same engine, trigger checks and per-workflow exclusion as the operator.
export function withProductionRun(config, raw, trigger, dispatch) {
  const value = workflow(raw, config);
  if (!value.active || !value.versionId || value.activeVersionId !== value.versionId) {
    throw fault('N8N_VERSION', 'Select the published version before starting a run.');
  }
  return withRunTool(config, raw, value, null, 'production', trigger, dispatch);
}

export async function withWorkflowControl(directory, workflowId, operate, executionId) {
  const provider = service(directory);
  if (provider.actions.has(workflowId)) throw fault('N8N_BUSY', 'Another control is in progress.');
  provider.actions.add(workflowId);
  try { return await operate(); }
  finally {
    provider.detailReads.delete(`workflow:${workflowId}`);
    if (executionId) provider.detailReads.delete(`execution:${workflowId}:${executionId}`);
    provider.actions.delete(workflowId);
    void provider.refresh();
  }
}

function inputless(row) {
  return Array.isArray(row?.nodes) ? row.nodes.filter(node =>
    node?.disabled !== true && (node?.type === manualTrigger || node?.type === scheduleTrigger) &&
    typeof node.name === 'string' && node.name.length > 0 && node.name.length <= 250) : [];
}

export function runTriggers(raw, value, live) {
  const published = value.activeVersionId === value.versionId ? raw :
    (live ?? (raw?.activeVersion?.versionId === value.activeVersionId ? raw.activeVersion : null));
  return {
    manual: inputless(raw).map(node => node.name),
    production: value.active && value.activeVersionId
      ? inputless(published).filter(node => node.type === scheduleTrigger).map(node => node.name) : [],
  };
}

const workflowFingerprint = row => hash([row.name, row.tags, row.state, row.versionId, row.activeVersionId, row.updatedAt]);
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
    if (provider.closed) return;
    clearInterval(timer);
    provider.closed = true;
    provider.detailReads.clear();
    await provider.refreshing;
    provider.commandBook?.close();
    provider.cache?.close();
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
  else if (method === 'GET' && parts.length === 1 && section === 'runs') value = await provider.runList(query);
  else if (method === 'GET' && parts.length === 1 && section === 'upcoming') value = await provider.upcoming(query);
  else if (method === 'POST' && parts.length === 1 && section === 'refresh') value = await provider.refresh();
  else if (section === 'workflows' && id(workflowId)) {
    if (method === 'GET' && parts.length === 2) {
      value = await provider.projectRecord(`workflow:${workflowId}`, saved => provider.detail(workflowId, saved), workflowId);
      if (provider.commandBook) value = { ...value, unresolved: provider.commandBook.unresolved(provider.config.instanceId, workflowId) };
    }
    if (method === 'GET' && parts.length === 4 && id(childId)) {
      if (child === 'versions') value = await provider.projectRecord(`version:${workflowId}:${childId}`, () => provider.versionDetail(workflowId, childId), workflowId);
      if (child === 'executions') value = await provider.projectRecord(`execution:${workflowId}:${childId}`, () => provider.runDetail(workflowId, childId), workflowId);
      if (value?.execution) value = { ...value, instanceId: provider.config.instanceId };
      if (value?.execution && provider.commandBook) value = { ...value, unresolved: provider.commandBook.unresolved(provider.config.instanceId, workflowId, childId) };
    }
    if (method === 'POST' && parts.length === 4 && child === 'actions' && ['publish', 'unpublish', 'run'].includes(childId)) {
      value = await provider.action(workflowId, null, childId, body);
    }
    if (method === 'POST' && parts.length === 6 && child === 'executions' && id(childId) &&
        executionActions === 'actions' && ['stop', 'retry'].includes(executionAction)) {
      value = await provider.action(workflowId, childId, executionAction, body);
    }
    if (method === 'POST' && ((parts.length === 4 && child === 'actions' && childId === 'review') ||
        (parts.length === 6 && child === 'executions' && id(childId) && executionActions === 'actions' && executionAction === 'review'))) {
      if (role !== 'ui' || !provider.commandBook) throw fault('N8N_COMMAND', 'No operator receipt available.', 409);
      value = provider.commandBook.review(provider.config.instanceId, workflowId, child === 'executions' ? childId : null, body);
      provider.emit({ key: `command:${value.commandId}:reviewed`, type: 'control', status: 'resolved',
        workflowId, requestId: value.commandId });
    }
  }
  return redact(value, provider.config ?? {});
}
