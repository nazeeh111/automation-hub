import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import evidence from '../hub/sample/evidence.json' with { type: 'json' };
import { sampleRoute } from '../hub/sample/service.mjs';
import { startHub } from '../hub/service.mjs';

const base = '/api/sample/n8n';
const get = (suffix = '', query = {}) => sampleRoute({
  method: 'GET', path: `${base}${suffix}`, query: new URLSearchParams(query),
});
const sha256 = value => createHash('sha256').update(value).digest('hex');

test('sample routes expose the captured graphs, metadata and exact sanitized execution projections', () => {
  const inventory = get();
  const { source } = evidence;
  assert.equal(sha256(JSON.stringify(evidence.workflows)), source.projectionSha256);
  assert.equal(inventory.sample, true);
  assert.equal(inventory.observedAt, evidence.observedAt);
  assert.equal(inventory.sourceEvidenceAt, evidence.observedAt);
  assert.equal(inventory.connection.baseUrl, null);
  assert.match(inventory.connection.instanceId, /^sample:/);
  assert.equal(inventory.defaultWorkflowId, 'sample-dispatch');
  const landing = get(`/workflows/${inventory.defaultWorkflowId}/executions/${inventory.defaultExecutionId}`);
  assert.equal(landing.graphSource, 'execution');
  assert.equal(landing.result.artifacts[0].name, 'dispatch-release.csv');
  assert.deepEqual(inventory.workflows, evidence.workflows.map(row => row.workflow));
  assert.equal(inventory.workflows.length, 3);
  assert.equal(new Set(inventory.workflows.flatMap(row => row.tags)).size, 3);
  for (const record of evidence.workflows) {
    const { id } = record.workflow;
    const prefix = `/workflows/${id}`;
    const detail = get(prefix);
    assert.deepEqual(detail.graph, record.graph);
    assert.deepEqual(detail.workflow.controls, []);
    assert.equal(detail.workflow.url, null);
    assert.equal(detail.schedules.upcoming.entries.length, 0);
    for (const captured of record.versions) {
      const actual = get(`${prefix}/versions/${captured.versionId}`);
      assert.equal(actual.sample, true);
      assert.deepEqual(actual.graph, captured.graph);
      assert.ok(source.responses.some(item => item.path.endsWith(`/workflows/${id}/versions/${captured.versionId}`)));
    }
    assert.deepEqual(get(`${prefix}/runs`).executions, detail.executions);
    const filtered = get('/runs', { workflowId: id, state: 'recent' }).runs;
    assert.deepEqual(filtered.map(row => row.id), detail.executions.map(row => row.id));
    assert.ok(filtered.every(row => row.workflowName === record.workflow.name));
    for (const captured of record.executions) {
      const actual = get(`${prefix}/executions/${captured.execution.id}`);
      assert.equal(actual.sample, true);
      assert.equal(actual.sourceEvidenceAt, inventory.sourceEvidenceAt);
      assert.equal(actual.url, null);
      assert.deepEqual(actual.execution.controls, []);
      assert.ok(['error', 'success'].includes(actual.execution.status));
      assert.deepEqual(actual.result, captured.result);
      assert.deepEqual(actual.graph, captured.graph);
      assert.equal(actual.graphSource, 'execution');
      assert.deepEqual(actual.trace, captured.trace);
      assert.deepEqual(new Set(actual.result.edges.map(edge => JSON.stringify(edge))),
        new Set(actual.trace.edges.filter(edge => edge.traversed).map(({ traversed, ...edge }) => JSON.stringify(edge))));
      assert.deepEqual(get(`${prefix}/runs/${captured.execution.id}`), actual);
      assert.ok(source.responses.some(item =>
        item.path.endsWith(`/executions/${captured.execution.id}?includeData=true`) && /^[a-f0-9]{64}$/.test(item.sha256)));
    }
  }
  const [held, release] = get('/workflows/sample-dispatch/runs').executions;
  assert.notEqual(held.versionId, release.versionId);
  const read = run => get(`/workflows/sample-dispatch/executions/${run.id}`);
  assert.equal(read(release).result.artifacts[0].name, 'dispatch-release.csv');
  assert.deepEqual(read(held).result.artifacts, []);
  const condition = run => read(run).result.nodes.find(node => node.nodeId === 'match').attempts[0].outputPorts;
  assert.deepEqual(condition(release).map(port => port.count), [6, 2]);
  assert.deepEqual(condition(held).map(port => port.count), [0, 6]);
  for (const [run, target, visited] of [[held, 'depot', false], [held, 'hold', true], [release, 'hold', false]]) {
    assert.equal(read(run).trace.edges.find(edge => edge.target === target).traversed, visited);
  }
  inventory.workflows[0].name = 'changed by caller';
  assert.notEqual(get().workflows[0].name, inventory.workflows[0].name);
});

test('sample run monitor serves only terminal evidence under the recent filter', () => {
  const active = get('/runs', { state: 'active' });
  assert.deepEqual(active, get('/runs'));
  assert.equal(active.sample, true);
  assert.equal(active.observationState, 'offline');
  assert.equal(active.coverage, 'unavailable');
  assert.deepEqual(active.runs, []);
  assert.deepEqual(Object.keys(active.sources), ['running', 'new', 'waiting']);
  assert.ok(Object.values(active.sources).every(source => source.observationState === 'unavailable'));

  const recent = get('/runs', { state: 'recent' });
  assert.equal(recent.observedAt, evidence.observedAt);
  assert.equal(recent.coverage, 'complete');
  assert.deepEqual(recent.runs.map(row => row.status), ['error', 'success', 'success', 'success']);
  assert.ok(recent.runs.every(row => row.stoppedAt && row.workflowName && row.observedAt === evidence.observedAt &&
    row.observationState === 'offline' && !row.controls.length));
  assert.deepEqual(Object.keys(recent.sources), ['recent']);
  const limited = get('/runs', { state: 'recent', limit: '2' });
  assert.equal(limited.coverage, 'partial');
  assert.equal(limited.truncated, true);
  assert.deepEqual(limited.runs, recent.runs.slice(0, 2));
  for (const query of [{ state: 'running' }, { limit: '201' }, { limit: '0' }, { limit: '2.5' }]) {
    assert.throws(() => get('/runs', query), { status: 400, code: 'N8N_RUN_QUERY' });
  }
});

test('sample upcoming validates the observer range and never predicts a live run', () => {
  const from = '2026-01-01T00:00:00Z';
  const to = '2026-12-31T00:00:00Z';
  assert.deepEqual(get('/upcoming', { from, to, limit: '200' }), get('/upcoming'));
  assert.equal(get('/upcoming').state, 'unavailable');
  assert.deepEqual(get('/upcoming').entries, []);
  for (const query of [
    { from: 'bad' }, { from, to: from }, { from, to: '2028-01-01T00:00:00Z' },
    { limit: '201' }, { limit: '1.5' }, { limit: '0' },
  ]) assert.throws(() => get('/upcoming', query), { status: 400, code: 'N8N_SCHEDULE_RANGE' });
  assert.equal(sampleRoute({ method: 'GET', path: '/api/n8n' }), undefined);
  assert.equal(sampleRoute({ method: 'GET', path: `${base}-other` }), undefined);
  const [dispatch, shelf] = evidence.workflows;
  for (const suffix of [
    '/workflows/live-only',
    `/workflows/${shelf.workflow.id}/executions/${dispatch.executions[0].execution.id}`,
    `/workflows/${shelf.workflow.id}/versions/${dispatch.versions[0].versionId}`,
    `/workflows/${dispatch.workflow.id}/executions/${dispatch.executions[0].execution.id}/extra`,
  ]) assert.throws(() => get(suffix), { status: 404 });
});

test('private Hub sample requests cannot reach the live provider or alter Hub state', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hub-sample-integration-'));
  let realReads = 0;
  let hub;
  try {
    hub = await startHub({ directory, port: 0, modules: {
      sample: { sampleRoute },
      n8n: { n8nRoute: () => { realReads++; return { instance: 'live-fixture' }; } },
      connect: { connectRoute: () => assert.fail('Sample request must not reach settings.') },
    } });
    const ui = (await readFile(join(directory, 'ui.token'), 'utf8')).trim();
    const reporter = (await readFile(join(directory, 'reporter.token'), 'utf8')).trim();
    const request = (path, { token = ui, method = 'GET' } = {}) => fetch(hub.origin + path, {
      method, headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    async function files() {
      return Object.fromEntries(await Promise.all((await readdir(directory)).map(async name =>
        [name, sha256(await readFile(join(directory, name)))])));
    }
    const before = await files();
    assert.equal((await request(base, { token: null })).status, 401);
    assert.equal((await request(base, { token: reporter })).status, 403);
    assert.equal((await request(base)).status, 200);
    assert.equal((await request(`${base}/upcoming?limit=0`)).status, 400);
    assert.equal((await request(`${base}/runs?state=recent&limit=700`)).status, 400);
    assert.equal((await (await request(`${base}/runs?state=recent&limit=2`)).json()).runs.length, 2);
    const detail = await (await request(`${base}/workflows/sample-dispatch`)).json();
    assert.equal(detail.sample, true);
    for (const [method, suffix] of [
      ['HEAD', ''], ['POST', '/refresh'], ['POST', '/workflows/sample-dispatch/actions/run'],
      ['PATCH', '/workflows/sample-dispatch'], ['PUT', ''], ['DELETE', '/workflows/sample-dispatch'],
    ]) assert.equal((await request(`${base}${suffix}`, { method })).status, 405);
    assert.equal(realReads, 0);
    assert.deepEqual(await (await request('/api/n8n')).json(), { instance: 'live-fixture' });
    assert.equal(realReads, 1);
    assert.deepEqual(await files(), before);
  } finally {
    await hub?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
