import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executionGraph, result } from '../hub/n8n/projection.mjs';
import { n8nRoute, startObserver } from '../hub/n8n/service.mjs';

const startTime = Date.parse('2026-12-01T14:00:00.000Z');
const createdAt = '2026-12-01T13:59:59.000Z';
const versionId = 'recorded-revision';
const workflowId = 'daily-review';
const workflowData = {
  id: workflowId, versionId,
  nodes: [
    { id: 'first', name: 'First', type: 'n8n-nodes-base.noOp' },
    { id: 'second', name: 'Second', type: 'n8n-nodes-base.noOp' },
    { id: 'third', name: 'Third', type: 'n8n-nodes-base.noOp' },
  ],
  connections: {
    First: { main: [[], [{ node: 'Second', type: 'main', index: 0 }, { node: 'Third', type: 'main', index: 0 }]] },
    Third: { main: [[{ node: 'Second', type: 'main', index: 0 }]] },
  },
};
const executionRow = (id, status, extra) => ({
  id, status, workflowId, mode: 'trigger', workflowVersionId: versionId,
  startedAt: status === 'new' ? null : '2026-12-01T14:00:00Z',
  ...extra,
});

test('node and branch evidence is taken from saved attempts and exact input provenance', () => {
  const row = executionRow('11', 'running', {
    workflowData,
    data: { resultData: { runData: {
      First: [{
        executionIndex: 0, startTime, executionTime: 3, executionStatus: 'success', source: [],
        data: { main: [[], [{ json: { summary: 'Published', password: 'private-fixture-string' } }]] },
      }],
      Second: [
        { executionIndex: 1, startTime: startTime + 4, executionTime: 2, executionStatus: 'error',
          source: [{ previousNode: 'First', previousNodeOutput: 1, previousNodeRun: 0 }],
          error: { name: 'NodeOperationError', httpCode: '422', message: 'Fixture rejected', stack: 'private-fixture-string' } },
        { executionIndex: 3, startTime: startTime + 10, executionTime: 1, executionStatus: 'success',
          data: { main: [[{ json: {} }]] } },
      ],
      Third: [{ executionIndex: 2, executionStatus: 'success', data: { main: [[{ json: {} }]] } }],
    } } },
  });
  const observed = result(row);
  assert.equal(observed.evidenceState, 'partial');
  assert.equal(observed.evidenceReason, 'active');
  assert.deepEqual(observed.edges, [{ source: 'first', target: 'second', type: 'main', sourceIndex: 1, targetIndex: 0 }]);
  assert.deepEqual(observed.nodes[0].attempts[0].outputPorts,
    [{ type: 'main', index: 0, count: 0 }, { type: 'main', index: 1, count: 1 }]);
  const second = observed.nodes[1];
  assert.equal(second.nodeId, 'second');
  assert.equal(second.startTime, startTime + 4);
  assert.equal(second.executionTime, 3);
  assert.equal(second.runs, 2);
  assert.equal(second.failed, true);
  assert.deepEqual(second.attempts[0].error,
    { kind: 'NodeOperationError', httpStatus: 422, nodeName: 'Second', message: 'Fixture rejected', messageOmitted: false });
  assert.doesNotMatch(JSON.stringify(observed), /private-fixture-string/);

  row.data.redactionInfo = { isRedacted: true };
  const redacted = result(row);
  assert.equal(redacted.nodes[0].attempts[0].outputPorts[1].count, null);
  assert.equal(redacted.nodes[1].attempts[0].error.message, null);
  assert.deepEqual(redacted.nodes[0].preview, []);

  row.workflowVersionId = 'different-revision';
  assert.equal(executionGraph(row), null);
  const unbound = result(row);
  assert.equal(unbound.nodes[0].nodeId, null);
  assert.deepEqual(unbound.edges, []);
});

test('no node progress is derived from an active status or a definition alone', () => {
  const row = executionRow('11', 'running', { workflowData, data: { resultData: { runData: {} } } });
  const observed = result(row);
  assert.equal(observed.evidenceState, 'unavailable');
  assert.equal(observed.evidenceReason, 'not_saved');
  assert.deepEqual(observed.nodes, []);
  assert.deepEqual(observed.edges, []);
  assert.equal(result({ ...row, dataTooLargeToDisplay: true }).evidenceReason, 'size_limit');
});

test('cross-workflow observations isolate status filters, bound reads and retain offline evidence', async t => {
  let phase = 'active';
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const status = url.searchParams.get('status');
    requests.push({ pathname: url.pathname, status, includeData: url.searchParams.get('includeData') });
    const json = data => response.setHeader('Content-Type', 'application/json').end(JSON.stringify(data));
    const list = (data, nextCursor = null) => json({ data, nextCursor });
    if (phase === 'rate') return response.writeHead(429).end();
    if (url.pathname === '/api/v1/discover') return json({ data: { scopes: [], resources: {
      execution: { endpoints: [{ operationId: 'stopExecution' }] },
    } } });
    if (url.pathname === '/api/v1/workflows') return list([
      { id: workflowId, name: 'Daily review', versionId: 'a-new-draft' },
      { id: 'second-workflow', name: 'Second workflow', versionId: 'other-draft' },
    ]);
    if (url.pathname === '/api/v1/executions/11') {
      return json(url.searchParams.get('includeData') === 'false' ? executionRow(11, 'success', { createdAt })
        : executionRow(11, 'running', { createdAt, workflowData, data: { resultData: { runData: {} } } }));
    }
    if (url.pathname !== '/api/v1/executions') return response.writeHead(404).end();
    if (status === null) return list([executionRow('14', 'success')]);
    if (phase === 'waiting-outage' && status === 'waiting') return response.writeHead(503).end();
    if (phase === 'empty') return list([]);
    if (phase === 'unbounded') {
      return status === 'waiting' ? list([], url.searchParams.has('cursor') ? 'next-b' : 'next-a') : list([]);
    }
    if (status === 'running') return list([executionRow('11', 'running', { workflowVersionId: undefined })]);
    if (status === 'new') return list([executionRow('12', 'new', { workflowId: 'second-workflow', waitTill: null })]);
    return list([executionRow('13', 'waiting', { waitTill: '2026-12-08T15:00:00Z' })]);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const directory = await mkdtemp(join(tmpdir(), 'hub-telemetry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = {
    HUB_N8N_URL: `http://127.0.0.1:${server.address().port}`,
    HUB_N8N_API_KEY: 'telemetry-only-fixture',
    HUB_N8N_CONTROLS: '1',
    HUB_N8N_MCP_TOKEN: undefined,
    HUB_N8N_INSTANCE_ID: undefined,
  };
  const original = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  const setEnv = values => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  };
  setEnv(env);
  t.after(() => setEnv(original));

  const request = (method, path, search = '') => n8nRoute({ method, path, query: new URLSearchParams(search), directory, role: 'ui' });
  const refresh = () => request('POST', '/api/n8n/refresh');
  const list = query => request('GET', '/api/n8n/runs', query);
  let stop = startObserver({ directory, emit: () => {} });
  t.after(() => stop());
  const active = await list('state=active');
  assert.equal(active.coverage, 'complete');
  assert.equal(active.observationState, 'observed');
  assert.equal(active.runs.length, 3);
  const running = active.runs.find(run => run.id === '11');
  assert.equal(running.status, 'running');
  assert.equal(running.versionId, versionId);
  assert.equal(running.createdAt, createdAt);
  assert.equal(running.workflowName, 'Daily review');
  assert.deepEqual(running.controls, ['stop']);
  const queued = active.runs.find(run => run.id === '12');
  assert.equal(queued.status, 'new');
  assert.equal(queued.startedAt, null);
  assert.equal(queued.workflowName, 'Second workflow');
  assert.equal(active.runs.find(run => run.id === '13').waitTill, '2026-12-08T15:00:00.000Z');
  const recent = await list('state=recent');
  assert.deepEqual(recent.runs.map(x => x.id), ['14']);
  const limited = await list('limit=1');
  assert.equal(limited.coverage, 'partial');
  assert.equal(limited.truncated, true);
  await assert.rejects(list('state=unknown'), error => error.status === 400);
  const detail = await request('GET', `/api/n8n/workflows/${workflowId}/executions/11`);
  assert.equal(detail.graphSource, 'execution');
  assert.equal(detail.result.evidenceState, 'unavailable');

  phase = 'unbounded';
  await refresh();
  const incomplete = await list();
  assert.deepEqual(incomplete.runs, []);
  assert.equal(incomplete.sources.waiting.coverage, 'partial');
  assert.equal(incomplete.coverage, 'partial');
  phase = 'empty';
  await refresh();
  const empty = await list();
  assert.equal(empty.coverage, 'complete');
  assert.deepEqual(empty.runs, []);

  phase = 'active';
  await refresh();
  const lastGood = await list();
  phase = 'waiting-outage';
  await refresh();
  const mixed = await list();
  assert.equal(mixed.observationState, 'observed');
  assert.equal(mixed.coverage, 'partial');
  const retained = mixed.runs.find(run => run.id === '13');
  assert.equal(retained.observationState, 'offline');
  assert.equal(retained.observedAt, lastGood.sources.waiting.observedAt);
  assert.deepEqual(retained.controls, []);
  assert.equal(mixed.runs.find(run => run.id === '11').observationState, 'observed');

  phase = 'rate';
  await refresh();
  const offline = await list();
  assert.equal(offline.observationState, 'offline');
  assert.equal(offline.coverage, 'unavailable');
  assert.equal(offline.observedAt, mixed.observedAt);
  assert.equal(offline.sources.running.reason, 'N8N_RATE_LIMIT');
  assert.ok(offline.runs.every(run => run.observationState === 'offline' && !run.controls.length));
  const requestCount = requests.length;
  await refresh();
  await list('state=recent');
  const cachedDetail = await request('GET', `/api/n8n/workflows/${workflowId}/executions/11`);
  assert.equal(cachedDetail.observationState, 'offline');
  assert.equal(cachedDetail.observedAt, detail.observedAt);
  assert.deepEqual(cachedDetail.execution.controls, []);
  assert.equal(requests.length, requestCount);
  assert.equal(requests.filter(request => request.pathname === '/api/v1/executions/11' && request.includeData === 'false').length, 1);

  await stop();
  delete process.env.HUB_N8N_API_KEY;
  stop = startObserver({ directory, emit: () => {} });
  const restored = await list();
  assert.equal(restored.observationState, 'offline');
  assert.equal(restored.observedAt, mixed.observedAt);
  assert.deepEqual(restored.runs, offline.runs);
});
