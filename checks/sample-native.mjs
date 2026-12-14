// Runs inside the network-disabled capture container. Only projections and hashes leave it.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { installedAPI, mcpTool, mcpTools, withMCP } from '../hub/n8n/client.mjs';
import { execution, executionGraph, graph, result, schedules, version, workflow } from '../hub/n8n/projection.mjs';
import { initial, revision } from '../hub/sample/workflows.mjs';

const baseUrl = 'http://127.0.0.1:5678';
const source = JSON.parse(process.argv[2]);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const jsonHash = value => sha256(JSON.stringify(value));
const random = () => randomBytes(24).toString('hex');
const receipts = [];
let cookie;
let apiKey;
let mcpToken;

async function request(path, { method = 'GET', body, capture = false } = {}) {
  const headers = { Accept: 'application/json' };
  if (path.startsWith('/rest/')) {
    headers['browser-id'] = 'hub-sample-capture';
    if (cookie) headers.Cookie = cookie;
  } else if (apiKey) headers['X-N8N-API-KEY'] = apiKey;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(baseUrl + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (path === '/rest/owner/setup') cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(response.ok, `${method} ${path} returned HTTP ${response.status}`);
  if (response.status === 204) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (capture) receipts.push({ path, observedAt: new Date().toISOString(), sha256: sha256(bytes) });
  return JSON.parse(bytes);
}

async function eventually(operation, description) {
  for (let attempt = 0; attempt < 90; attempt++) {
    const value = await operation();
    if (value) return value;
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

await eventually(async () => {
  try {
    return (await fetch(`${baseUrl}/healthz/readiness`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}, 'readiness');
await request('/rest/owner/setup', { method: 'POST', body: {
  email: 'warehouse-fixture@example.invalid', firstName: 'Warehouse', lastName: 'Fixture', password: `A1!${random()}`,
} });
assert.ok(cookie);
const scopeResponse = await request('/rest/api-keys/scopes');
const scopes = scopeResponse.data.map(scope => typeof scope === 'string' ? scope : scope.name);
const required = ['workflow:list', 'workflow:read', 'workflow:update', 'workflowTags:update', 'execution:list', 'execution:read', 'tag:create'];
for (const scope of required) assert.ok(scopes.includes(scope), `Missing capture scope: ${scope}`);
apiKey = (await request('/rest/api-keys', { method: 'POST', body: {
  label: 'Disposable warehouse showcase', scopes: required, expiresAt: Math.floor(Date.now() / 1000) + 3600,
} })).data.rawApiKey;
await request('/rest/mcp/settings', { method: 'PATCH', body: { mcpAccessEnabled: true } });
mcpToken = (await request('/rest/mcp/api-key')).data.apiKey;
assert.ok(apiKey && mcpToken);
const config = { baseUrl, apiKey, mcpToken };
const api = (path, options) => request(`/api/v1${path}`, options);
const read = path => api(path, { capture: true });
const discovered = await installedAPI(config);
for (const operation of ['getWorkflow', 'getWorkflowHistory', 'getExecution']) {
  assert.ok(discovered.operations.includes(operation), `Missing capture operation: ${operation}`);
}

function nodeTrace(raw, definition) {
  const runData = raw.data.resultData.runData;
  assert.ok(runData && typeof runData === 'object');
  const trace = definition.nodes.map(node => {
    const runs = runData[node.name] ?? [];
    const portItems = [];
    for (const run of runs) {
      for (const [index, items] of (run.data?.main ?? []).entries()) {
        portItems[index] = (portItems[index] ?? 0) + (items?.length ?? 0);
      }
    }
    return { nodeId: node.id, runs: runs.length, portItems };
  });
  const edges = definition.edges.map(edge => {
    const previous = definition.nodes.find(node => node.id === edge.source).name;
    const target = definition.nodes.find(node => node.id === edge.target).name;
    const traversed = edge.type === 'main' && (runData[target] ?? []).some(run => {
      const entry = run.source?.[edge.targetIndex];
      return entry?.previousNode === previous && (entry.previousNodeOutput ?? 0) === edge.sourceIndex &&
        Boolean(runData[previous]?.[entry.previousNodeRun ?? 0]);
    });
    return { ...edge, traversed };
  });
  return { nodes: trace, edges };
}

async function startAndRead(rpc, expected, status) {
  const { id, nodes } = expected;
  const raw = await read(`/workflows/${id}?excludePinnedData=true`);
  assert.equal(raw.id, id, 'Import must preserve the stable sample workflow ID');
  assert.deepEqual(graph(raw), graph(expected), 'n8n persisted the intended graph');
  assert.deepEqual(raw.nodes.map(node => node.parameters), nodes.map(node => node.parameters));
  const details = await mcpTool(rpc, 'get_workflow_details', { workflowId: id });
  assert.equal(details.workflow.id, id);
  assert.equal(details.workflow.versionId, raw.versionId);
  assert.equal(details.workflow.canExecute, true);
  const started = await mcpTool(rpc, 'execute_workflow', {
    workflowId: id, executionMode: 'manual', triggerNodeName: nodes[0].name,
  });
  assert.equal(started.status, 'started');
  const path = `/executions/${started.executionId}`;
  await eventually(async () => {
    const metadata = await api(`${path}?includeData=false`);
    return metadata.stoppedAt && ['success', 'error', 'crashed', 'canceled'].includes(metadata.status);
  }, `completed execution ${started.executionId}`);
  const native = await read(`${path}?includeData=true`);
  const projected = execution(native);
  assert.equal(projected.id, String(started.executionId));
  assert.equal(projected.workflowId, id);
  assert.equal(projected.status, status, result(native).error?.message);
  assert.equal(projected.versionId, raw.versionId);
  assert.ok(projected.startedAt && projected.stoppedAt);
  const definition = executionGraph(native);
  assert.deepEqual(definition, graph(raw));
  const trace = nodeTrace(native, definition);
  // Assert business totals inside the disposable engine. These fixture-specific
  // fields are deliberately absent from the observer's permitted preview fields.
  const rows = native.data.resultData.runData;
  const first = name => rows[name]?.[0].data.main[0][0].json;
  if (id === revision.workflow.id) {
    if (rows['Summarize release']) {
      assert.equal(first('Summarize release').pieces, 62);
      assert.equal(first('Prepare recheck queue').exceptions, 2);
    } else {
      assert.equal(first('Prepare dispatch hold').missing, 26);
    }
  }
  const output = result(native);
  assert.equal(output.state, 'available');
  assert.equal(output.evidenceState, 'available');
  assert.deepEqual(new Set(output.edges.map(edge => JSON.stringify(edge))),
    new Set(trace.edges.filter(edge => edge.traversed).map(({ traversed, ...edge }) => JSON.stringify(edge))),
    'Native source records and observer edge projection disagree.');
  for (const [index, node] of definition.nodes.entries()) {
    const actual = output.nodes.find(row => row.nodeId === node.id);
    const measurement = trace.nodes[index];
    assert.equal(actual?.runs ?? 0, measurement.runs);
    assert.equal(actual?.outputItemCount ?? 0, measurement.portItems.reduce((sum, count) => sum + count, 0));
    if (actual) {
      const runs = native.data.resultData.runData[node.name];
      for (const [index, attempt] of actual.attempts.entries()) {
        const raw = runs[index];
        assert.equal(attempt.executionIndex, raw.executionIndex);
        assert.equal(attempt.startTime, raw.startTime);
        assert.equal(attempt.executionTime, raw.executionTime);
        assert.deepEqual(attempt.outputPorts, (raw.data?.main ?? []).flatMap((items, port) =>
          Array.isArray(items) ? [{ type: 'main', index: port, count: items.length }] : []));
      }
    }
  }
  return {
    execution: { ...projected, revision: jsonHash([
      projected.status, projected.startedAt, projected.stoppedAt, projected.waitTill, projected.retrySuccessId,
    ]) },
    result: output, graph: definition, graphSource: 'execution', trace,
  };
}

const captures = await withMCP(config, async rpc => {
  const tools = await mcpTools(rpc);
  assert.ok(tools.get('get_workflow_details')?.properties?.workflowId);
  assert.ok(tools.get('execute_workflow')?.properties?.triggerNodeName);
  const records = [];
  for (const { workflow: definition, tag } of initial) {
    const id = definition.id;
    const tagRow = await api('/tags', { method: 'POST', body: { name: tag } });
    await api(`/workflows/${id}/tags`, { method: 'PUT', body: [{ id: tagRow.id }] });
    await request('/rest/mcp/workflows/toggle-access', {
      method: 'PATCH', body: { workflowIds: [id], availableInMCP: true },
    });
    const runs = [await startAndRead(rpc, definition, tag === 'controls' ? 'error' : 'success')];
    if (id === revision.workflow.id) {
      const { id: _, ...replacement } = revision.workflow;
      await api(`/workflows/${id}`, { method: 'PUT', body: replacement });
      runs.unshift(await startAndRead(rpc, revision.workflow, 'success'));
      assert.notEqual(runs[0].execution.versionId, runs[1].execution.versionId);
    }
    const current = await read(`/workflows/${id}?excludePinnedData=true`);
    const history = await read(`/workflows/${id}/history`);
    assert.equal(history.nextCursor, null);
    const versions = [];
    for (const metadata of history.data) {
      const versionId = metadata.versionId;
      const native = await read(`/workflows/${id}/versions/${versionId}`);
      const projection = graph(native);
      const savedRun = runs.find(row => row.execution.versionId === versionId);
      if (savedRun) assert.deepEqual(projection, savedRun.graph);
      versions.push({ ...version(native, id), graph: projection, schedules: schedules(native, {
        active: null, versionId, timezoneFallback: null,
      }) });
    }
    for (const run of runs) assert.ok(versions.some(item => item.versionId === run.execution.versionId));
    const nativeList = await read(`/executions?workflowId=${id}&includeData=false`);
    assert.equal(nativeList.nextCursor, null);
    assert.deepEqual(nativeList.data.map(row => String(row.id)), runs.map(row => row.execution.id));
    const projected = workflow(current, config);
    assert.ok(projected.tags.includes(tag));
    assert.equal(projected.active, false);
    projected.revision = jsonHash([
      projected.name, projected.tags, projected.state, projected.versionId, projected.activeVersionId, projected.updatedAt,
    ]);
    records.push({
      workflow: { ...projected, url: null, latestExecution: runs[0].execution, latestExecutionState: 'observed' },
      graph: graph(current), schedules: schedules(current, {
        active: projected.active, versionId: projected.versionId, timezoneFallback: 'Etc/UTC',
      }),
      versions, executions: runs,
    });
  }
  return records;
});

const [dispatch, shelf, ledger] = captures;
const [held, released] = dispatch.executions;
const portCounts = (run, id) => run.trace.nodes.find(node => node.nodeId === id).portItems;
const preview = (run, name) => run.result.nodes.find(node => node.name === name)?.preview[0];
assert.deepEqual(portCounts(released, 'load'), [10]);
assert.deepEqual(portCounts(released, 'match'), [6, 2]);
assert.deepEqual(portCounts(released, 'threshold'), [1, 0]);
assert.deepEqual(portCounts(released, 'hold'), []);
assert.equal(preview(released, 'Summarize release')?.status, 'Released');
assert.equal(preview(released, 'Prepare recheck queue')?.status, 'Recheck queued');
assert.equal(released.result.artifacts[0]?.name, 'dispatch-release.csv');
assert.equal(released.result.artifacts[0]?.mimeType, 'text/csv');
assert.deepEqual(portCounts(held, 'load'), [7]);
assert.deepEqual(portCounts(held, 'match'), [0, 6]);
assert.deepEqual(portCounts(held, 'threshold'), [0, 1]);
assert.deepEqual(portCounts(held, 'recheck'), []);
assert.equal(preview(held, 'Prepare dispatch hold')?.status, 'Held');
assert.deepEqual(held.result.artifacts, []);
for (const [run, target, visited] of [[released, 'hold', false], [held, 'hold', true], [held, 'depot', false]]) {
  assert.equal(run.trace.edges.find(edge => edge.target === target)?.traversed, visited);
}
assert.deepEqual(portCounts(shelf.executions[0], 'low'), [3, 2]);
assert.equal(shelf.executions[0].result.artifacts[0]?.name, 'shelf-restock.csv');
assert.equal(ledger.executions[0].result.error.nodeName, 'Reject ledger close');
assert.equal(ledger.executions[0].result.error.message, 'Transfer debits and credits do not balance.');

const capture = {
  schemaVersion: 1,
  observedAt: new Date().toISOString(),
  defaultWorkflowId: released.execution.workflowId,
  defaultExecutionId: released.execution.id,
  source: { ...source, projectionSha256: jsonHash(captures), responses: receipts },
  workflows: captures,
};
const output = JSON.stringify(capture);
for (const privateValue of [baseUrl, cookie, apiKey, mcpToken, 'warehouse-fixture@example.invalid']) {
  assert.ok(!output.includes(privateValue), 'A fixture-private value must never leave the container.');
}
console.log(output);
