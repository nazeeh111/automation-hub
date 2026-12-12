import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { configuration } from '../hub/n8n/client.mjs';
import { n8nRoute, startObserver } from '../hub/n8n/service.mjs';

const start = '2026-12-01T14:00:00.000Z';
const node = { id: 'prepare', name: 'Prepare', type: 'n8n-nodes-base.set' };
const workflow = { id: 'fixture', name: 'Fixture', versionId: 'executed', active: false, nodes: [node], connections: {} };
const execution = { id: '52', workflowId: 'fixture', status: 'success', mode: 'trigger',
  workflowVersionId: 'executed', createdAt: start, startedAt: start, stoppedAt: start };
const waiting = { ...execution, status: 'waiting', stoppedAt: null };
const output = { summary: 'Synthetic fixture', accountNumber: 123456789, pin: 1234, count: 7 };
const history = 'workflows/fixture';
const run = `${history}/executions/52`;

async function fixture(t, respond, controls = false) {
  const server = createServer((request, response) => {
    assert.equal(request.method, 'GET');
    const url = new URL(request.url, 'http://127.0.0.1');
    const json = data => response.setHeader('Content-Type', 'application/json').end(JSON.stringify(data));
    const list = (data, nextCursor = null) => json({ data, nextCursor });
    const status = code => response.writeHead(code).end();
    if (respond(url, { json, list, status })) return;
    if (url.pathname === '/api/v1/discover') return json({ data: { scopes: [], resources: {
      workflows: { endpoints: [{ operationId: 'getWorkflowHistory' }] },
    } } });
    if (url.pathname === '/api/v1/workflows') return list([workflow]);
    if (url.pathname === '/api/v1/workflows/fixture') return json(workflow);
    if (url.pathname === '/api/v1/workflows/fixture/history') return list([{ versionId: 'executed', workflowId: 'fixture' }]);
    if (url.pathname === '/api/v1/executions') return list([]);
    status(404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const directory = await mkdtemp(join(tmpdir(), 'hub-telemetry-review-'));
  const settings = { HUB_N8N_URL: `http://127.0.0.1:${server.address().port}`,
    HUB_N8N_API_KEY: 'review-fixture-key', HUB_N8N_INSTANCE_ID: 'review-fixture', HUB_N8N_MCP_TOKEN: '',
    HUB_N8N_CONTROLS: controls ? '1' : '0' };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  const config = configuration(settings);
  let stop;
  const restart = async () => {
    await stop?.();
    stop = startObserver({ directory, emit: () => {} });
  };
  t.after(async () => {
    await stop?.();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const request = (path, method = 'GET') => {
    const [route, query] = path.split('?');
    return n8nRoute({ method, path: `/api/n8n/${route}`, query: new URLSearchParams(query), directory, role: 'ui' });
  };
  return { request, restart, config, directory };
}

test('unbound workflow snapshots cannot authorize output or artifact previews; legacy cache is scrubbed', async t => {
  let phase = 'invalid';
  const { request, restart, config, directory } = await fixture(t, (url, { json, status }) => {
    if (phase === 'offline') return status(503);
    if (url.pathname !== '/api/v1/executions/52') return;
    const snapshot = { ...workflow, versionId: phase === 'invalid' ? 'draft' : 'executed' };
    if (phase === 'unbound') {
      delete snapshot.id;
      delete snapshot.versionId;
    }
    return json({ ...execution, id: phase === 'wrong-run' ? '53' : execution.id, workflowData: snapshot,
      data: { resultData: { runData: { Prepare: [{ startTime: Date.parse(start), executionTime: 7,
        executionStatus: 'success', data: { main: [[{ json: output, binary: { file: { fileName: 'fixture.csv' } } }]] } }] } } } });
  });
  const file = join(directory, 'n8n-observations.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE observations (instance TEXT, key TEXT, value TEXT, recorded_at INTEGER, PRIMARY KEY(instance,key))');
  const legacy = { execution, observedAt: start, graphSource: 'unavailable', graph: null, result: {
    state: 'available', nodes: [{ name: 'Prepare', nodeId: null, preview: [output], runs: 1 }],
    artifacts: [{ nodeName: 'Prepare', name: 'legacy-private-fixture.csv' }],
  } };
  db.prepare('INSERT INTO observations VALUES (?,?,?,?)').run(config.instanceId, 'execution:fixture:52', JSON.stringify(legacy), Date.parse(start));
  db.prepare('INSERT INTO observations VALUES (?,?,?,?)').run(config.instanceId, 'execution:fixture:53', JSON.stringify(legacy), Date.parse(start));
  db.close();

  phase = 'offline';
  await restart();
  const migrated = await request(run);
  assert.equal(migrated.observationState, 'offline');
  assert.equal(migrated.execution.status, 'success');
  assert.deepEqual(migrated.result.nodes[0].preview, []);
  assert.deepEqual(migrated.result.artifacts, []);
  assert.doesNotMatch(await readFile(file, 'utf8'), /123456789|legacy-private-fixture/);
  await assert.rejects(request(`${history}/executions/53`), { code: 'N8N_REMOTE' });

  phase = 'invalid';
  const unbound = await request(run);
  assert.equal(unbound.graphSource, 'unavailable');
  assert.equal(unbound.result.nodes[0].nodeId, null);
  assert.equal(unbound.result.evidenceReason, 'unbound_snapshot');
  assert.equal(unbound.result.nodes[0].attempts[0].executionTime, 7);
  assert.deepEqual(unbound.result.nodes[0].preview, []);
  assert.deepEqual(unbound.result.artifacts, []);
  phase = 'unbound';
  assert.deepEqual((await request(run)).result, unbound.result);

  phase = 'valid';
  const verified = await request(run);
  assert.equal(verified.graphSource, 'execution');
  assert.deepEqual(JSON.parse(JSON.stringify(verified.result.nodes[0].preview)), [{ summary: output.summary, count: 7 }]);
  phase = 'wrong-run';
  await assert.rejects(request(run), { status: 404, code: 'N8N_IDENTITY' });
  phase = 'offline';
  await restart();
  const offline = await request(run);
  assert.equal(offline.observationState, 'offline');
  assert.deepEqual(offline.result, verified.result);
  assert.doesNotMatch(await readFile(file, 'utf8'), /123456789|"pin"/);
});

test('a changed version without a readable graph never borrows an older graph or its publication control', async t => {
  let changed = false;
  const { request, restart } = await fixture(t, (url, { json }) => {
    if (url.pathname === '/api/v1/discover') return json({ data: { scopes: ['workflow:activate'], resources: {
      workflows: { endpoints: [{ operationId: 'publishWorkflow' }] },
    } } });
    if (changed && url.pathname === '/api/v1/workflows/fixture') {
      return json({ ...workflow, versionId: 'new-draft', nodes: null });
    }
  }, true);
  await restart();
  await request('refresh', 'POST');
  const first = await request(history);
  assert.ok(first.graph && first.workflow.controls.includes('publish'));
  changed = true;
  const next = await request(history);
  assert.equal(next.workflow.versionId, 'new-draft');
  assert.equal(next.graph, null);
  assert.equal(next.observations.graph.observationState, 'unavailable');
  assert.deepEqual(next.workflow.controls, []);
});

test('a positive terminal read supersedes retained active state, while absence cannot', async t => {
  let phase = 'waiting';
  const { request, restart } = await fixture(t, (url, { list, status }) => {
    if (phase === 'offline') return status(503);
    if (url.pathname !== '/api/v1/executions') return;
    const filter = url.searchParams.get('status');
    if (filter === 'waiting') return phase === 'waiting' ? list([waiting]) : status(503);
    return list(!filter && phase === 'terminal' ? [execution] : []);
  });
  await restart();
  assert.equal((await request('runs?state=active')).runs[0].status, 'waiting');
  phase = 'absence';
  await request('refresh', 'POST');
  const retained = await request('runs?state=active');
  assert.equal(retained.coverage, 'partial');
  assert.equal(retained.runs[0].observationState, 'offline');
  phase = 'terminal';
  await request('refresh', 'POST');
  assert.equal((await request('runs?state=recent')).runs[0].status, 'success');
  assert.deepEqual((await request('runs?state=active')).runs, []);
  phase = 'absence';
  await request('refresh', 'POST');
  assert.deepEqual((await request('runs?state=active')).runs, []);
  phase = 'offline';
  await restart();
  assert.deepEqual((await request('runs?state=active')).runs, []);
});

test('workflow detail retains failed child reads across restart; a complete empty history clears them', async t => {
  let phase = 'healthy';
  const { request, restart } = await fixture(t, (url, { list, status }) => {
    if (phase === 'offline') return status(503);
    if (url.pathname === '/api/v1/workflows/fixture' && phase === 'graph-outage') return status(503);
    if (url.pathname === '/api/v1/workflows/fixture/history' && phase === 'partial') return status(503);
    if (url.pathname !== '/api/v1/executions' || url.searchParams.get('workflowId') !== 'fixture') return;
    if (phase === 'partial') return status(503);
    if (phase === 'bounded') return list([], url.searchParams.has('cursor') ? 'page-2' : 'page-1');
    return list(phase === 'empty' || phase === 'graph-outage' ? [] : [execution]);
  });
  await restart();
  await request('refresh', 'POST');
  const healthy = await request(history);
  assert.equal(healthy.coverage.executions, 'complete');
  assert.deepEqual(healthy.executions.map(row => row.id), ['52']);

  phase = 'partial';
  const partial = await request(history);
  assert.equal(partial.observationState, 'observed');
  assert.equal(partial.coverage.executions, 'unavailable');
  assert.deepEqual(partial.executions.map(row => row.id), ['52']);
  for (const key of ['executions', 'versions']) {
    assert.equal(partial.observations[key].observationState, 'offline');
    assert.equal(partial.observations[key].observedAt, healthy.observations[key].observedAt);
  }

  phase = 'offline';
  await restart();
  const offline = await request(history);
  assert.equal(offline.observationState, 'offline');
  assert.equal(offline.observations.graph.observedAt, partial.observations.graph.observedAt);
  assert.equal(offline.observations.executions.observedAt, healthy.observations.executions.observedAt);
  assert.deepEqual(offline.executions.map(row => row.id), ['52']);
  assert.deepEqual(offline.versions.map(row => row.versionId), ['executed']);

  phase = 'bounded';
  const bounded = await request(history);
  assert.equal(bounded.coverage.executions, 'partial');
  assert.equal(bounded.executions[0].observationState, 'offline');
  assert.notEqual(bounded.workflow.latestExecutionState, 'absent');

  phase = 'graph-outage';
  const noRuns = await request(history);
  assert.deepEqual(noRuns.graph, healthy.graph);
  assert.equal(noRuns.observations.graph.observationState, 'offline');
  assert.equal(noRuns.coverage.executions, 'complete');
  assert.equal(noRuns.workflow.latestExecutionState, 'absent');
  assert.deepEqual(noRuns.executions, []);
});
