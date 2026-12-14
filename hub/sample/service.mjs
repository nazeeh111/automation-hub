import evidence from './evidence.json' with { type: 'json' };

const base = '/api/sample/n8n';
const { observedAt, workflows, source, defaultWorkflowId, defaultExecutionId } = evidence;
const provenance = { sample: true, observedAt, sourceEvidenceAt: observedAt };
const coverage = { executions: 'complete', versions: 'complete' };
const copy = value => structuredClone({ ...value, ...provenance });
const unavailable = () => ({ state: 'unavailable', reason: 'sample', entries: [] });
const error = (code, message, status) => Object.assign(new Error(message), { code, status });

function upcoming(query) {
  const fromValue = query.get('from');
  const toValue = query.get('to');
  const limitValue = query.get('limit') ?? '30';
  const from = fromValue === null ? Date.now() : Date.parse(fromValue);
  const to = toValue === null ? from + 31 * 86400000 : Date.parse(toValue);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 366 * 86400000 ||
      !/^[1-9]\d{0,2}$/.test(limitValue) || Number(limitValue) > 200) {
    throw error('N8N_SCHEDULE_RANGE', 'Use a valid schedule range up to 366 days and a limit from 1 to 200.', 400);
  }
  return copy(unavailable());
}

function runList(query) {
  const state = query.get('state') ?? 'active';
  const limitValue = query.get('limit') ?? '50';
  const limit = Number(limitValue);
  if (!['active', 'recent'].includes(state) || !/^[1-9]\d{0,2}$/.test(limitValue) || limit > 200) {
    throw error('N8N_RUN_QUERY', 'Choose active or recent runs and a limit from 1 to 200.', 400);
  }
  const recent = state === 'recent';
  const workflowId = query.get('workflowId');
  const records = workflowId === null ? workflows : workflows.filter(row => row.workflow.id === workflowId);
  const runs = recent ? records.flatMap(({ workflow, executions }) => executions
    .filter(({ execution }) => execution.stoppedAt && ['success', 'error', 'canceled', 'crashed'].includes(execution.status))
    .map(({ execution }) => ({ ...execution, workflowName: workflow.name, observedAt, observationState: 'offline' }))) : [];
  runs.sort((a, b) => (b.createdAt ?? b.startedAt ?? '').localeCompare(a.createdAt ?? a.startedAt ?? '') ||
    b.id.localeCompare(a.id, 'en', { numeric: true }));
  const truncated = runs.length > limit;
  return copy({
    state, runs: runs.slice(0, limit), observationState: 'offline',
    coverage: recent ? truncated ? 'partial' : 'complete' : 'unavailable',
    truncated, instanceId: source.instanceId,
    sources: Object.fromEntries((recent ? ['recent'] : ['running', 'new', 'waiting']).map(name => [name, {
      observationState: recent ? 'offline' : 'unavailable', observedAt: recent ? observedAt : null,
      coverage: recent ? 'complete' : 'unavailable', reason: 'SAMPLE_SNAPSHOT',
    }])),
  });
}

export function sampleRoute({ path, method, query = new URLSearchParams() }) {
  if (path !== base && !path.startsWith(`${base}/`)) return undefined;
  if (method !== 'GET') throw error('SAMPLE_READ_ONLY', 'The sample workspace is read-only.', 405);
  if (path === base) {
    return copy({
      connection: { state: 'unavailable', baseUrl: null, instanceId: source.instanceId, reason: 'SAMPLE_SNAPSHOT' },
      capabilities: {
        api: { state: 'unavailable', operations: [], source: null },
        mcp: { state: 'unavailable', tools: [], source: null },
      },
      defaultWorkflowId, defaultExecutionId,
      workflows: workflows.map(record => record.workflow),
      coverage: { workflows: 'complete', executions: 'complete' },
      observationState: 'offline',
    });
  }
  if (path === `${base}/upcoming`) return upcoming(query);
  if (path === `${base}/runs`) return runList(query);
  const [section, workflowId, collection, childId, ...extra] = path.slice(base.length + 1).split('/');
  const record = section === 'workflows' && workflows.find(item => item.workflow.id === workflowId);
  if (record && extra.length === 0) {
    const { workflow, graph, schedules, versions, executions } = record;
    const observed = { observationState: 'offline' };
    if (collection === undefined) {
      return copy({
        ...observed, workflow, graph, schedules: { ...schedules, upcoming: unavailable() },
        versions: versions.map(({ graph, schedules, ...metadata }) => metadata),
        executions: executions.map(run => run.execution), coverage,
      });
    }
    if (collection === 'versions') {
      const version = versions.find(row => row.versionId === childId);
      if (version) return copy({ ...observed, ...version });
    }
    if (collection === 'executions' || collection === 'runs') {
      if (childId === undefined) {
        return copy({ ...observed, executions: executions.map(run => run.execution), coverage: 'complete' });
      }
      const run = executions.find(row => row.execution.id === childId);
      if (run) return copy({ ...observed, ...run, instanceId: source.instanceId, url: null });
    }
  }
  throw error('SAMPLE_NOT_FOUND', 'This record is not in the sample capture.', 404);
}
