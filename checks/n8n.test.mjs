import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { api, configuration } from '../hub/n8n/client.mjs';
import { openObservationCache } from '../hub/n8n/cache.mjs';
import { CommandBook, commandIntent } from '../hub/n8n/commands.mjs';
import { result, safeCachedExecution, schedules } from '../hub/n8n/projection.mjs';
import { cronFields, occurrences, upcoming } from '../hub/n8n/schedule.mjs';
import { n8nRoute, startObserver } from '../hub/n8n/service.mjs';

const iso = values => values.map(value => new Date(value).toISOString());
const options = (from, to, limit = 10) => ({ from: Date.parse(from), to: Date.parse(to), limit });

test('cron projects the n8n forward gap and preserves real offset changes', () => {
  const opts = options('2026-03-07T00:00:00Z', '2026-03-10T00:00:00Z');
  assert.deepEqual(iso(occurrences(cronFields('30 2 * * *'), 'America/New_York', opts.from, opts.to, opts.limit)), [
    '2026-03-07T07:30:00.000Z', '2026-03-08T07:00:00.000Z', '2026-03-09T06:30:00.000Z',
  ]);
  const fall = options('2026-11-01T00:00:00Z', '2026-11-03T00:00:00Z');
  assert.deepEqual(iso(occurrences(cronFields('30 1 * * *'), 'America/New_York', fall.from, fall.to, fall.limit)), [
    '2026-11-01T05:30:00.000Z', '2026-11-02T06:30:00.000Z',
  ]);
  assert.equal(cronFields('0 2 * * MON-FRI')?.[5].length, 5);
  assert.equal(cronFields('0 2 * DEC SUN')?.[4][0], 12);
  assert.equal(cronFields('0 2 * * xyz'), null);
  assert.equal(cronFields('*/0 * * * *'), null);
});

test('schedule projections include named native rules and flag dynamic/private-state recurrences', () => {
  const scheduler = schedules({
    settings: { timezone: 'Etc/UTC' },
    nodes: [{ id: 'Schedule', type: 'n8n-nodes-base.scheduleTrigger', name: 'Schedule',
      parameters: { rule: { interval: [
        { field: 'seconds', secondsInterval: 30 },
        { field: 'days', daysInterval: 2, triggerAtHour: 9 },
        { field: 'cronExpression', expression: '={{ $vars.UNSAFE }}' },
      ] } },
    }],
  }, { active: true, versionId: 'v1' });
  const result = upcoming(scheduler, { id: 'workflow', name: 'Daily digest' }, {
    ...options('2026-12-01T00:00:00Z', '2026-12-01T00:01:00Z'), stableJitter: true,
  });
  assert.equal(result.state, 'partial');
  assert.deepEqual(result.entries.map(entry => ({ title: entry.title, start: entry.start })), [
    { title: 'Daily digest', start: '2026-12-01T00:00:30.000Z' },
    { title: 'Daily digest', start: '2026-12-01T00:01:00.000Z' },
  ]);
  assert.ok(!JSON.stringify(scheduler).includes('UNSAFE'));
});

test('result projection retains permitted values and artifact details while filtering sensitive fields and channels', () => {
  const binary = { fileName: 'report.csv', mimeType: 'text/csv', fileSize: '42 B', fileExtension: 'csv',
    id: 'fixture-internal-ref', data: 'fixture-content-bytes', url: 'https://example.invalid/raw' };
  const run = item => [{ data: { main: [[item]] } }];
  const row = {
    workflowId: 'fixture',
    workflowData: { id: 'fixture', connections: {}, nodes: [
      { name: 'Request', type: 'n8n-nodes-base.httpRequest' },
      { name: 'Summary', type: 'n8n-nodes-base.set' },
    ] },
    data: { resultData: {
      error: { name: 'NodeOperationError', message: 'Fixture rejected', httpCode: '422', stack: 'fixture-stack', node: { name: 'Summary' } },
      runData: {
        Request: run({ json: { count: 1000, message: 'Raw HTTP' } }),
        Summary: run({ json: { count: 7, message: 'All done', apiKey: 'fixture-key', headers: { value: 'fixture-header' },
          body: 'fixture-body', summary: 'Bearer fixture-auth', tokenCount: 9, password: 8675309 }, binary: { output: binary } }),
      },
    } },
  };
  const projection = result(row);
  assert.deepEqual(projection.nodes[0].preview, []);
  assert.deepEqual({ ...projection.nodes[1].preview[0] }, { count: 7, message: 'All done' });
  assert.deepEqual(projection.artifacts, [{ nodeName: 'Summary', name: 'report.csv', mimeType: 'text/csv', size: '42 B', extension: 'csv' }]);
  assert.deepEqual(projection.error, { kind: 'NodeOperationError', httpStatus: 422, nodeName: 'Summary', message: 'Fixture rejected', messageOmitted: false });
  assert.doesNotMatch(JSON.stringify(projection), /fixture-(?:internal|content|stack|key|header|body|auth)/);
  row.data.resultData.error.message = 'Credential error with https://example.invalid/private';
  assert.equal(result(row).error.message, null);
  row.data.redactionInfo = { isRedacted: true };
  const redacted = result(row);
  assert.equal(redacted.state, 'redacted');
  assert.equal(redacted.nodes[1].outputItemCount, null);
  assert.deepEqual(redacted.nodes[1].preview, []);
  assert.deepEqual(redacted.artifacts, []);
});

test('turning off report previews removes their rows from cached execution reads', t => {
  const before = process.env.HUB_N8N_ARTIFACT_PREVIEWS;
  t.after(() => {
    if (before === undefined) delete process.env.HUB_N8N_ARTIFACT_PREVIEWS;
    else process.env.HUB_N8N_ARTIFACT_PREVIEWS = before;
  });
  const record = {
    execution: {workflowId:'fixture', id:'1'}, graphSource:'execution',
    graph:{ nodes:[{id:'report', name:'Report', type:'n8n-nodes-base.set'}] },
    result:{ state:'available', nodes:[{nodeId:'report', name:'Report'}], artifacts:[{
      name:'totals.json', nodeName:'Report', mimeType:'application/json', preview:[{count:2, note:'private field'}],
    }] },
  };
  const read = () => safeCachedExecution('execution:fixture:1', record).result.artifacts;
  process.env.HUB_N8N_ARTIFACT_PREVIEWS = '1';
  assert.deepEqual(read()[0].preview, [{count:2}]);
  delete process.env.HUB_N8N_ARTIFACT_PREVIEWS;
  assert.equal(read()[0].preview, undefined);
  process.env.HUB_N8N_ARTIFACT_PREVIEWS = '1';
  record.result.state = 'redacted';
  assert.deepEqual(read(), []);
});

test('transport never follows an authenticated server redirect', async () => {
  let sent = false;
  const redirect = createServer((request, response) => {
    if (request.url === '/unexpected') { sent = true; response.end('never'); return; }
    response.writeHead(302, { Location: '/unexpected' }).end();
  });
  await new Promise(resolve => redirect.listen(0, '127.0.0.1', resolve));
  try {
    const config = configuration({ HUB_N8N_URL: `http://127.0.0.1:${redirect.address().port}`, HUB_N8N_API_KEY: 'fixture-only-key' });
    await assert.rejects(api(config, '/workflows'), error => error.code === 'N8N_REDIRECT');
    assert.equal(sent, false);
  } finally {
    await new Promise(resolve => redirect.close(resolve));
  }
});

test('a command left pending on disk is reconciled instead of dispatched again after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hub-n8n-command-'));
  const id = randomUUID();
  const revision = 'a'.repeat(64);
  const intent = commandIntent('stable-instance', 'run', 'workflow', null, { commandId: id, revision });
  const first = new CommandBook(directory);
  try {
    assert.equal(first.reserve(intent), null);
    assert.equal(first.read(intent).status, 'pending');
  } finally { first.close(); }
  const second = new CommandBook(directory);
  try {
    assert.equal(second.reserve(intent).status, 'needs_reconciliation');
    const differentId = commandIntent('stable-instance', 'run', 'workflow', null, { commandId: randomUUID(), revision });
    assert.throws(() => second.reserve(differentId), error => error.status === 409);
    const otherInstance = commandIntent('another-instance', 'run', 'workflow', null, { commandId: id, revision });
    assert.throws(() => second.reserve(otherInstance), error => error.status === 409);
  } finally {
    second.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('operator logical instance identity survives an endpoint move without aliasing unrelated endpoints', () => {
  const a = { HUB_N8N_URL: 'https://example.invalid/n8n' };
  const b = { HUB_N8N_URL: 'https://other.invalid' };
  const logical = { HUB_N8N_INSTANCE_ID: 'same-instance' };
  assert.notEqual(configuration(a).instanceId, configuration(b).instanceId);
  assert.equal(configuration({ ...a, ...logical }).instanceId, configuration({ ...b, ...logical }).instanceId);
});

test('retained observations are redacted and belong to the configured logical instance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hub-n8n-observations-'));
  const config = configuration({ HUB_N8N_URL: 'https://old.invalid', HUB_N8N_INSTANCE_ID: 'fixture',
    HUB_N8N_API_KEY: 'temporary-fixture-secret' });
  const initial = openObservationCache(directory, config);
  const observedAt = '2026-12-01T14:00:00.000Z';
  try {
    initial.set('inventory', { observedAt, workflows: [{ id: 'direct', name: 'temporary-fixture-secret' }], coverage: { workflows: 'complete' } });
  } finally { initial.close(); }
  const newConfig = configuration({ HUB_N8N_URL: 'https://different-url.invalid', HUB_N8N_INSTANCE_ID: 'fixture' });
  const moved = openObservationCache(directory, newConfig);
  const unrelated = openObservationCache(directory, configuration({ HUB_N8N_URL: 'https://new-instance.invalid' }));
  try {
    assert.equal(moved.get('inventory').observedAt, observedAt);
    assert.equal(moved.get('inventory').workflows[0].name, '[redacted]');
    assert.equal(unrelated.get('inventory'), null);
  } finally {
    moved.close();
    unrelated.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('incomplete collections preserve last-known workflows/runs without inferring a cancellation', async () => {
  let phase = 'initial';
  const json = (response, data) => response.setHeader('Content-Type', 'application/json').end(JSON.stringify(data));
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const cursor = Number(url.searchParams.get('cursor') ?? 0);
    const old = { id: 'earlier', name: 'Earlier visible workflow', active: false, versionId: 'initial' };
    const other = { id: `current-${cursor}`, name: 'Other workflow', active: false, versionId: 'initial' };
    const run = { id: '1', workflowId: old.id, status: 'running', mode: 'manual' };
    if (url.pathname === '/api/v1/discover') return json(response, { data: { scopes: [], resources: {} } });
    if (url.pathname === '/api/v1/workflows') {
      if (phase === 'initial') return json(response, { data: [old, other], nextCursor: null });
      return json(response, { data: [other], nextCursor: phase === 'partial' ? String(cursor + 1) : null });
    }
    if (url.pathname === '/api/v1/executions') {
      return json(response, { data: phase === 'initial' ? [run] : [], nextCursor: phase === 'partial' ? String(cursor + 1) : null });
    }
    response.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const original = Object.fromEntries(['HUB_N8N_URL', 'HUB_N8N_API_KEY', 'HUB_N8N_MCP_TOKEN'].map(name => [name, process.env[name]]));
  process.env.HUB_N8N_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.HUB_N8N_API_KEY = 'fixture-only-key';
  delete process.env.HUB_N8N_MCP_TOKEN;
  const directory = await mkdtemp(join(tmpdir(), 'hub-n8n-pages-'));
  const events = [];
  const emit = event => events.push(event);
  const stop = startObserver({ directory, emit });
  const refresh = () => n8nRoute({ method: 'POST', path: '/api/n8n/refresh', body: {}, directory, emit });
  try {
    const initial = await refresh();
    assert.equal(initial.workflows.find(row => row.id === 'earlier').latestExecution.status, 'running');
    assert.equal(initial.workflows.find(row => row.id === 'current-0').latestExecutionState, 'absent');
    phase = 'partial';
    const partial = await refresh();
    assert.equal(partial.coverage.workflows, 'partial');
    const retained = partial.workflows.find(row => row.id === 'earlier');
    assert.equal(retained.latestExecutionState, 'partial');
    assert.equal(retained.latestExecution.status, 'running');
    assert.ok(!events.some(event => event.workflowId === 'earlier' && event.status === 'offline'));
    phase = 'complete';
    const complete = await refresh();
    assert.equal(complete.workflows.some(row => row.id === 'earlier'), false);
    assert.ok(events.some(event => event.workflowId === 'earlier' && event.status === 'offline'));
    assert.ok(!events.some(event => event.executionId === '1' && event.status === 'canceled'));
  } finally {
    await stop();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});
