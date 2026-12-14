import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configuration, installedAPI, mcpTool, mcpTools, withMCP } from '../hub/n8n/client.mjs';
import { n8nRoute, startObserver } from '../hub/n8n/service.mjs';
import { cronFields, occurrences, upcoming } from '../hub/n8n/schedule.mjs';
import { startHub } from '../hub/service.mjs';

const image = 'docker.n8n.io/n8nio/n8n:2.50.9@sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573';
const name = `automation-hub-author-${randomBytes(5).toString('hex')}`;
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const secret = () => randomBytes(24).toString('hex');
const screenshots = process.argv.includes('--screenshots');
const screenshotFolder = new URL('../docs/screenshots/', import.meta.url);
let runningContainer = false;

function node(name, type, parameters, x) {
  return { id: name, name, type: `n8n-nodes-base.${type}`, typeVersion: 1, position: [x, 0], parameters };
}

async function eventually(operation) {
  for (let i = 0; i < 100; i++) {
    const result = await operation();
    if (result) return result;
    await delay(500);
  }
  throw new Error('Timed out waiting for the isolated n8n fixture');
}

async function checkGraph(page, heading) {
  const graph = page.getByRole('region', { name: 'Workflow diagram; scroll to pan' });
  await page.getByRole('heading', { name: heading, exact: true }).waitFor();
  await graph.waitFor();
  assert.deepEqual(await graph.locator('.hub-graph-node strong').allTextContents(), ['Schedule', 'Data', 'Report']);
  assert.equal(await graph.locator('svg.hub-graph-edges > path').count(), 2);
  await page.getByText('Nodes and connections in text', { exact: true }).click();
  const connections = page.getByText(/^Connects to Data(?:$| ·)/);
  await connections.waitFor();
  assert.equal(await page.getByText(/^Connects to Report(?:$| ·)/).isVisible(), true);
  await page.getByText('Nodes and connections in text', { exact: true }).click();
}

async function browserSession(hub, token) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch(process.env.HUB_UI_CHANNEL ? { channel: process.env.HUB_UI_CHANNEL } : {});
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 950 }, reducedMotion: 'reduce', timezoneId: 'UTC' });
    page.setDefaultTimeout(35_000);
    const requests = { refreshes: 0, failures: 0 };
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/n8n/refresh') requests.refreshes++;
    });
    page.on('pageerror', () => requests.failures++);
    await page.goto(`${hub.origin}/#session=${encodeURIComponent(token)}`);
    await page.getByRole('complementary', { name: 'Automation index' }).waitFor();
    await page.getByRole('link', { name: /Hub scheduled fixture/ }).waitFor();
    assert.equal(page.url().includes(token), false);
    return { browser, page, requests };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

try {
  docker('run', '--rm', '-d', '--name', name, '--label', 'com.automation-hub.author.isolated=true', '-p', '127.0.0.1::5678',
    '-e', 'N8N_SECURE_COOKIE=false', '-e', 'N8N_DIAGNOSTICS_ENABLED=false',
    '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false', '-e', 'GENERIC_TIMEZONE=Etc/UTC', image);
  runningContainer = true;
  const base = `http://${docker('port', name, '5678/tcp')}`;
  await eventually(async () => {
    try { return (await fetch(`${base}/healthz/readiness`)).ok; } catch { return false; }
  });
  const dstCases = [
    ['30 2 * * *', '2026-03-07T00:00:00Z', 3],
    ['30 1 * * *', '2026-11-01T00:00:00Z', 2],
  ];
  const intervalCases = [
    { field: 'minutes', minutesInterval: 5 },
    { field: 'seconds', secondsInterval: 7 },
    { field: 'hours' },
    { field: 'days' },
    { field: 'weeks', triggerAtDay: [2, 4] },
    { field: 'months' },
  ];
  const fixtureWorkflow = { id: 'ScheduleFixture01', name: 'Schedule comparison fixture' };
  const trigger = { nodeId: 'FixtureSchedule', name: 'Schedule', type: 'n8n-nodes-base.scheduleTrigger' };
  const horizon = Date.parse('2026-01-01T00:00:00Z');
  const timezone = 'America/New_York';
  const [nativeDST, nativeIntervals] = JSON.parse(docker('exec', name, 'node', '-e', `
    const { createRequire } = require('node:module');
    const { dirname, join } = require('node:path');
    const origin = '/usr/local/lib/node_modules/n8n';
    const modulePath = require.resolve('n8n-nodes-base/package.json', { paths: [origin] });
    const { CronTime } = createRequire(modulePath)('cron');
    const { toCronExpression, withIntervalDefaults } =
      require(join(dirname(modulePath), 'dist/nodes/Schedule/GenericFunctions.js'));
    const { dstCases, intervalCases, key, start, zone } = JSON.parse(process.argv[1]);
    const nextDates = (expression, start, count) => {
      const schedule = new CronTime(expression, zone);
      let next = new Date(start);
      return Array.from({ length: count }, () => {
        next = schedule.getNextDateFrom(next, zone).toJSDate();
        return next.toISOString();
      });
    };
    console.log(JSON.stringify([
      dstCases.map(([expression, start, count]) => nextDates(expression, start, count)),
      intervalCases.map(rule => nextDates(toCronExpression(withIntervalDefaults(rule), key), start, 3))
    ]));
  `, JSON.stringify({ dstCases, intervalCases, key: `${fixtureWorkflow.id}:${trigger.nodeId}`, start: horizon, zone: timezone })));
  dstCases.forEach(([expression, start, count], index) => {
    const from = Date.parse(start);
    const ours = occurrences(cronFields(expression), timezone, from, from + 7 * 86400000, count);
    assert.deepEqual(ours.map(instant => new Date(instant).toISOString()), nativeDST[index]);
    if (expression === '30 1 * * *') {
      const split = Date.parse('2026-11-01T06:05:00Z');
      const first = occurrences(cronFields(expression), timezone, from, split, count);
      const next = occurrences(cronFields(expression), timezone, split, from + 7 * 86400000, count - first.length);
      assert.deepEqual([...first, ...next].map(instant => new Date(instant).toISOString()), nativeDST[index]);
    }
  });
  intervalCases.forEach((rule, index) => {
    const schedule = { state: 'active', timezone, triggers: [{ ...trigger, rules: [rule] }] };
    const projected = upcoming(schedule, fixtureWorkflow, { from: horizon, limit: 3, stableJitter: true });
    assert.equal(projected.state, 'projected', rule.field);
    assert.deepEqual(projected.entries.map(({ start }) => start), nativeIntervals[index], rule.field);
  });
  let cookie;
  let apiKey;
  let mcpToken;
  const request = async (path, { method = 'GET', body, editor = false, idempotencyKey } = {}) => {
    const headers = { Accept: 'application/json' };
    if (editor && cookie) headers.Cookie = cookie;
    if (editor) headers['browser-id'] = 'hub-isolated-n8n-fixture';
    if (!editor && apiKey) headers['X-N8N-API-KEY'] = apiKey;
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error' });
    if (editor && !cookie) cookie = response.headers.get('set-cookie')?.split(';')[0];
    assert.ok(response.ok, `${method} ${path} returned ${response.status}`);
    return response.status === 204 ? null : await response.json();
  };
  await request('/rest/owner/setup', { editor: true, method: 'POST', body: {
    email: 'fixture@example.invalid', firstName: 'Hub', lastName: 'Fixture', password: `A1!${secret()}`,
  } });
  assert.ok(cookie, 'The disposable owner session is available');
  const scopeResponse = await request('/rest/api-keys/scopes', { editor: true });
  const scopes = scopeResponse.data.map(scope => typeof scope === 'string' ? scope : scope.name);
  apiKey = (await request('/rest/api-keys', { editor: true, method: 'POST', body: {
    label: 'Disposable Hub fixture', scopes, expiresAt: Math.floor(Date.now() / 1000) + 3600,
  } })).data.rawApiKey;
  assert.ok(apiKey, 'A disposable API key was created');
  await request('/rest/mcp/settings', { editor: true, method: 'PATCH', body: { mcpAccessEnabled: true } });
  mcpToken = (await request('/rest/mcp/api-key', { editor: true })).data.apiKey;
  assert.ok(mcpToken, 'A disposable MCP token was created');
  const marker = secret();
  const payload = {
    name: 'Hub scheduled fixture',
    nodes: [
      node('Schedule', 'scheduleTrigger', { rule: { interval: [{ field: 'cronExpression', expression: '0 0 1 1 *' }] } }, 0),
      node('Data', 'set', { values: {
        string: [{ name: 'message', value: 'Fixture finished' }, { name: 'apiKey', value: marker }],
        number: [{ name: 'count', value: 7 }],
      } }, 200),
      node('Report', 'convertToFile', { operation: 'csv', options: { fileName: 'fixture.csv' } }, 400),
    ],
    connections: {
      Schedule: { main: [[{ node: 'Data', type: 'main', index: 0 }]] },
      Data: { main: [[{ node: 'Report', type: 'main', index: 0 }]] },
    },
    settings: { timezone: 'Etc/UTC', saveManualExecutions: true },
  };
  const workflow = await request('/api/v1/workflows', { method: 'POST', body: payload });
  await request('/rest/mcp/workflows/toggle-access', { editor: true, method: 'PATCH', body: { workflowIds: [workflow.id], availableInMCP: true } });

  const config = configuration({ HUB_N8N_URL: base, HUB_N8N_API_KEY: apiKey, HUB_N8N_MCP_TOKEN: mcpToken });
  const installed = await installedAPI(config);
  assert.ok(installed.operations.includes('publishWorkflow'));
  assert.ok(installed.operations.includes('getExecutions'), `Visible operations: ${installed.operations.join(', ')}`);
  await withMCP(config, async rpc => {
    const tools = await mcpTools(rpc);
    assert.ok(tools.has('execute_workflow'));
    const details = await mcpTool(rpc, 'get_workflow_details', { workflowId: workflow.id });
    assert.equal(details.workflow.id, workflow.id);
    assert.ok(tools.get('execute_workflow').properties.executionMode);
  });
  Object.assign(process.env, { HUB_N8N_URL: base, HUB_N8N_API_KEY: apiKey, HUB_N8N_MCP_TOKEN: mcpToken,
    HUB_N8N_CONTROLS: '1', HUB_N8N_SCHEDULE_VERSION: '2.50.9' });
  const directory = await mkdtemp(join(tmpdir(), 'hub-n8n-live-'));
  const events = [];
  const emit = event => events.push(event);
  let stop = startObserver({ directory, emit });
  const route = (method, path, body = {}, query = new URLSearchParams()) => n8nRoute({
    method, path: `/api/n8n${path}`, body, query, directory, emit,
  });
  const workflowPath = `/workflows/${workflow.id}`;
  try {
    const list = await route('POST', '/refresh');
    assert.equal(list.connection.state, 'ready', list.connection.reason);
    assert.equal(list.capabilities.mcp.state, 'ready');
    assert.equal(list.workflows.length, 1);
    assert.ok(list.workflows[0].controls.includes('publish'));
    assert.ok(list.workflows[0].controls.includes('run'));
    const detail = await route('GET', workflowPath);
    assert.equal(detail.workflow.state, 'inactive');
    assert.equal(detail.graph.edges[0].source, 'Schedule');
    assert.equal(detail.schedules.state, 'inactive');
    assert.equal(detail.coverage.versions, 'complete');
    const initialVersion = detail.workflow.versionId;
    assert.ok(detail.versions.some(version => version.versionId === initialVersion));
    const historical = await route('GET', `${workflowPath}/versions/${initialVersion}`);
    assert.equal(historical.graph.nodes.length, 3);
    await assert.rejects(route('POST', `${workflowPath}/actions/publish`), error => error.status === 400);
    await route('POST', `${workflowPath}/actions/publish`, { confirmed: true, versionId: initialVersion });
    const published = await route('GET', workflowPath);
    assert.equal(published.workflow.state, 'active');
    assert.equal(published.schedules.upcoming.state, 'projected');
    const year = new Date().getUTCFullYear() + 1;
    const upcoming = await route('GET', '/upcoming', {}, new URLSearchParams({
      from: new Date(Date.UTC(year - 1, 11, 31)).toISOString(), to: new Date(Date.UTC(year, 0, 2)).toISOString(),
    }));
    assert.equal(upcoming.entries[0].start, `${year}-01-01T00:00:00.000Z`);
    const command = { confirmed: true, executionMode: 'production', commandId: randomUUID(), revision: published.workflow.revision };
    const started = await route('POST', `${workflowPath}/actions/run`, command);
    assert.equal(started.status, 'accepted');
    assert.ok(started.executionId);
    assert.deepEqual(await route('POST', `${workflowPath}/actions/run`, command), started);
    await assert.rejects(route('POST', `${workflowPath}/actions/run`, { ...command, executionMode: 'manual' }), error => error.status === 409);
    await assert.rejects(route('POST', `${workflowPath}/actions/run`, { ...command, commandId: randomUUID() }), error => error.status === 409);
    await stop();
    stop = startObserver({ directory, emit });
    assert.deepEqual(await route('POST', `${workflowPath}/actions/run`, command), started);
    const runPath = `${workflowPath}/executions/${started.executionId}`;
    const receipt = await eventually(async () => {
      const run = await route('GET', runPath).catch(() => null);
      return run?.execution.status === 'success' && run;
    });
    assert.ok(receipt.result.nodes.some(node => node.preview.some(item => item.message === 'Fixture finished' && item.count === 7)));
    assert.ok(receipt.result.artifacts.some(artifact => artifact.nodeName === 'Report' && artifact.mimeType === 'text/csv'));
    assert.ok(!JSON.stringify(receipt).includes(marker));
    assert.equal(receipt.instanceId, list.connection.instanceId);
    assert.equal(receipt.execution.versionId, initialVersion);
    await route('POST', '/refresh');
    assert.ok(events.some(event => event.type === 'workflow' && event.status === 'changed'));
    assert.ok(events.some(event => event.type === 'execution' && event.status === 'success'));
    assert.ok(!JSON.stringify(events).includes(marker));
    await route('POST', `${workflowPath}/actions/unpublish`, { confirmed: true, versionId: initialVersion });
    assert.equal((await route('GET', workflowPath)).workflow.state, 'inactive');

    async function runFixture(label, finish) {
      const first = payload.nodes[0];
      const native = await request('/api/v1/workflows', { method: 'POST', body: {
        name: label, nodes: [first, finish], settings: payload.settings,
        connections: { [first.name]: { main: [[{ node: finish.name, type: 'main', index: 0 }]] } },
      } });
      await request('/rest/mcp/workflows/toggle-access', { editor: true, method: 'PATCH', body: {
        workflowIds: [native.id], availableInMCP: true,
      } });
      const path = `/workflows/${native.id}`;
      const draft = await route('GET', path);
      await route('POST', `${path}/actions/publish`, { confirmed: true, versionId: draft.workflow.versionId });
      const ready = await route('GET', path);
      const started = await route('POST', `${path}/actions/run`, { confirmed: true, executionMode: 'production',
        commandId: randomUUID(), revision: ready.workflow.revision });
      assert.equal(started.status, 'accepted');
      return { path, run: `${path}/executions/${started.executionId}`, id: started.executionId };
    }

    const failure = await runFixture('Hub failing fixture', node('Fail', 'stopAndError', {
      errorType: 'errorMessage', errorMessage: 'The fixture failed deliberately',
    }, 200));
    const failed = await eventually(async () => {
      const read = await route('GET', failure.run).catch(() => null);
      return read?.execution.status === 'error' && read;
    });
    assert.equal(failed.result.error.message, 'The fixture failed deliberately');
    const retryCommand = { confirmed: true, commandId: randomUUID(), revision: failed.execution.revision };
    const retried = await route('POST', `${failure.run}/actions/retry`, retryCommand);
    assert.notEqual(retried.executionId, failure.id);
    assert.deepEqual(await route('POST', `${failure.run}/actions/retry`, retryCommand), retried);
    const nativeRetryReceipt = await request(`/api/v1/executions/${failure.id}/retry`, {
      method: 'POST', body: { loadWorkflow: false }, idempotencyKey: retryCommand.commandId,
    });
    assert.equal(nativeRetryReceipt.id, retried.executionId, 'n8n must replay the same native execution for Hub Retry’s command ID');
    const retryReceipt = await eventually(async () => {
      const read = await route('GET', `${failure.path}/executions/${retried.executionId}`).catch(() => null);
      return read?.execution.status === 'error' && read;
    });
    assert.equal(retryReceipt.execution.retryOf, failure.id);

    const wait = await runFixture('Hub waiting fixture', node('Wait', 'wait', {
      resume: 'timeInterval', amount: 2, unit: 'minutes',
    }, 200));
    const waiting = await eventually(async () => {
      const read = await route('GET', wait.run).catch(() => null);
      return read?.execution.status === 'waiting' && read;
    });
    assert.ok(waiting.execution.waitTill);
    assert.ok(waiting.execution.controls.includes('stop'));
    await route('POST', '/refresh');
    assert.ok(events.some(event => event.executionId === wait.id && event.status === 'waiting'));
    await route('POST', `${wait.run}/actions/stop`, { confirmed: true });
    await eventually(async () => (await route('GET', wait.run).catch(() => null))?.execution.status === 'canceled');

    const nativeTimer = await request('/api/v1/workflows', { method: 'POST', body: {
      name: 'Hub native timer fixture',
      nodes: [node('Timer', 'scheduleTrigger', { rule: { interval: [{ field: 'seconds', secondsInterval: 5 }] } }, 0),
        node('Done', 'noOp', {}, 200)],
      connections: { Timer: { main: [[{ node: 'Done', type: 'main', index: 0 }]] } },
      settings: payload.settings,
    } });
    const timerPath = `/workflows/${nativeTimer.id}`;
    await route('POST', `${timerPath}/actions/publish`, { confirmed: true, versionId: nativeTimer.versionId });
    const timer = await route('GET', timerPath);
    assert.equal(timer.schedules.upcoming.state, 'projected');
    assert.equal(new Date(timer.schedules.upcoming.entries[0].start).getUTCSeconds() % 5, 0);
    const timerRun = await eventually(async () => {
      const detail = await route('GET', timerPath);
      return detail.executions.find(item => item.mode === 'trigger' && item.status === 'success');
    });
    assert.ok(timerRun.id);

    const hubDirectory = await mkdtemp(join(tmpdir(), 'hub-n8n-http-'));
    const hub = await startHub({ directory: hubDirectory, port: 0, ...(screenshots ? {} : { modules: { n8n: { n8nRoute, startObserver } } }) });
    let viewer;
    try {
      const token = async role => (await readFile(join(hubDirectory, `${role}.token`), 'utf8')).trim();
      const uiToken = await token('ui');
      const uiHeaders = { Authorization: `Bearer ${uiToken}` };
      const getHub = async path => {
        const response = await fetch(`${hub.origin}/api/${path}`, { headers: uiHeaders });
        assert.equal(response.status, 200, `Private Hub read failed for ${path}`);
        return response.json();
      };
      const endpoint = `${hub.origin}/api/n8n${runPath}`;
      assert.equal((await fetch(endpoint)).status, 401);
      assert.equal((await fetch(endpoint, { headers: { Authorization: `Bearer ${await token('reporter')}` } })).status, 403);
      const response = await fetch(endpoint, { headers: uiHeaders });
      assert.equal(response.status, 200);
      const body = await response.text();
      assert.match(body, /Fixture finished/);
      for (const privateValue of [marker, apiKey, mcpToken]) assert.ok(!body.includes(privateValue));
      if (screenshots) viewer = await browserSession(hub, uiToken);
      const initial = await eventually(async () => {
        const inventory = await getHub('n8n');
        return inventory.connection.state === 'ready' && inventory;
      });
      const baseline = (await getHub('summary')).through;
      const draftName = 'Synthetic report draft';
      const finalName = 'Dispatch receipts';
      assert.ok(initial.workflows.every(item => item.name !== draftName));
      const createdAt = Date.now();
      const nativeDraft = await request('/api/v1/workflows', { method: 'POST', body: { ...payload, name: draftName } });
      const observedDraft = await eventually(async () => {
        const inventory = await getHub('n8n');
        return inventory.workflows.some(item => item.id === nativeDraft.id && item.name === draftName) && inventory;
      });
      assert.equal(observedDraft.workflows.find(item => item.id === nativeDraft.id).state, 'inactive');
      const creationDelay = Date.parse(observedDraft.observedAt) - createdAt;
      if (viewer) await viewer.page.getByRole('link', { name: new RegExp(draftName) }).waitFor();

      const editedAt = Date.now();
      const finalPayload = { ...payload, name: finalName, nodes: payload.nodes.map(item => item.name === 'Data'
        ? { ...item, parameters: { ...item.parameters, keepOnlySet: true } } : item) };
      await request(`/api/v1/workflows/${nativeDraft.id}`, { method: 'PUT', body: finalPayload });
      const edited = await request(`/api/v1/workflows/${nativeDraft.id}`);
      assert.notEqual(edited.versionId, nativeDraft.versionId);
      await request('/rest/mcp/workflows/toggle-access', { editor: true, method: 'PATCH', body: {
        workflowIds: [nativeDraft.id], availableInMCP: true,
      } });
      await request(`/api/v1/workflows/${nativeDraft.id}/publish`, { method: 'POST', body: { versionId: edited.versionId } });
      const observedEdit = await eventually(async () => {
        const inventory = await getHub('n8n');
        return inventory.workflows.some(item => item.id === nativeDraft.id && item.name === finalName &&
          item.activeVersionId === edited.versionId && item.state === 'active') && inventory;
      });
      const editDelay = Date.parse(observedEdit.observedAt) - editedAt;
      const tagName = 'Reporting';
      const nativeTag = await request('/api/v1/tags', { method: 'POST', body: { name: tagName } });
      const taggedAt = Date.now();
      const historyBeforeTags = (await getHub('summary')).through;
      await request(`/api/v1/workflows/${nativeDraft.id}/tags`, { method: 'PUT', body: [{ id: nativeTag.id }] });
      const tagged = await eventually(async () => {
        const inventory = await getHub('n8n');
        return inventory.workflows.some(item => item.id === nativeDraft.id && item.tags.includes(tagName)) && inventory;
      });
      const tagsDelay = Date.parse(tagged.observedAt) - taggedAt;
      assert.notEqual(tagged.workflows.find(item => item.id === nativeDraft.id).revision,
        observedEdit.workflows.find(item => item.id === nativeDraft.id).revision);
      assert.deepEqual(tagged.workflows.find(item => item.id === workflow.id).tags, []);
      assert.ok((await getHub(`n8n/workflows/${nativeDraft.id}`)).workflow.tags.includes(tagName));
      const tagEvents = await getHub(`events?after=${historyBeforeTags}`);
      assert.ok(tagEvents.events.some(event => event.source === 'n8n' && event.status === 'changed'));
      if (viewer) {
        const link = viewer.page.getByRole('link', { name: new RegExp(finalName) });
        const purpose = viewer.page.getByRole('combobox', { name: 'Purpose' });
        await purpose.locator('option').filter({ hasText: tagName }).waitFor({ state: 'attached' });
        await purpose.selectOption(tagName);
        await link.waitFor();
        await viewer.page.getByRole('link', { name: /Hub scheduled fixture/ }).waitFor({ state: 'hidden' });
        await purpose.selectOption('');
        await viewer.page.getByRole('link', { name: /Hub scheduled fixture/ }).waitFor();
        await viewer.page.getByRole('listitem').filter({ has: link }).getByText('Active', { exact: true }).waitFor();
        await link.click();
        await viewer.page.getByRole('heading', { name: finalName, exact: true }).waitFor();
        await checkGraph(viewer.page, 'Current graph');
        await viewer.page.getByRole('heading', { name: 'Version history', exact: true }).waitFor();
        const currentVersion = viewer.page.getByRole('button', { name: new RegExp(edited.versionId) });
        await currentVersion.waitFor();
        assert.match(await currentVersion.innerText(), /Published/);
        await viewer.page.getByText('No executions were returned.', { exact: true }).waitFor();
      }

      const startedAt = Date.now();
      const externalRun = await withMCP(config, rpc => mcpTool(rpc, 'execute_workflow', {
        workflowId: nativeDraft.id, executionMode: 'production', triggerNodeName: 'Schedule',
      }));
      assert.equal(externalRun.status, 'started');
      const observedRun = await eventually(async () => {
        const inventory = await getHub('n8n');
        const execution = inventory.workflows.find(item => item.id === nativeDraft.id)?.latestExecution;
        return execution?.id === externalRun.executionId && execution.status === 'success' && inventory;
      });
      const runDelay = Date.parse(observedRun.observedAt) - startedAt;
      const activity = await getHub(`events?after=${baseline}`);
      const events = activity.events.filter(event => event.source === 'n8n');
      for (const status of ['created', 'changed', 'success']) assert.ok(events.some(event => event.status === status));
      console.log(`Automatic observer, without refresh POST: external creation ${creationDelay} ms; version/publication change ${editDelay} ms; tag assignment ${tagsDelay} ms; successful external run ${runDelay} ms.`);

      if (viewer) {
        const { page, requests } = viewer;
        const execution = page.getByRole('button', { name: new RegExp(`Execution ${externalRun.executionId}\\b`) });
        await execution.waitFor();
        assert.match(await execution.innerText(), /Success/);
        const assertPrivate = async () => {
          const rendered = await page.locator('body').innerText();
          for (const value of [uiToken, apiKey, mcpToken, marker, 'fixture@example.invalid']) assert.ok(!rendered.includes(value));
        };
        await assertPrivate();
        await page.evaluate(() => window.scrollTo(0, 0));
        const graphShot = await page.screenshot({ fullPage: true, animations: 'disabled' });
        await execution.click();
        await page.getByRole('heading', { name: finalName, exact: true }).waitFor();
        await page.getByRole('heading', { name:'Execution graph',exact:true }).waitFor();
        await page.getByRole('combobox',{name:'Snapshot'}).waitFor();
        assert.equal(await page.getByRole('combobox',{name:'Snapshot'}).inputValue(),`run:${externalRun.executionId}`);
        const metadata = page.locator('.hub-evidence').filter({ has: page.getByRole('heading', { name: 'Execution metadata', exact: true }) });
         await metadata.getByText('Success', { exact: true }).waitFor();
         await metadata.getByText('Times and identifiers', { exact: true }).click();
        await metadata.getByText(edited.versionId, { exact: true }).waitFor();
        await checkGraph(page, 'Execution graph');
        await page.getByRole('heading', { name: 'Execution result', exact: true }).waitFor();
        const dataResult = page.locator('.hub-checks > li').filter({ hasText: 'Data' });
        assert.match(await dataResult.innerText(), /1 run/);
        assert.match(await dataResult.innerText(), /1 output item/);
        await dataResult.getByText('Output preview (1)', { exact: true }).click();
        assert.match(await dataResult.innerText(), /"message": "Fixture finished"/);
        assert.match(await dataResult.innerText(), /"count": 7/);
        await page.getByRole('heading', { name: 'Artifact metadata', exact: true }).waitFor();
        const artifact = page.getByRole('listitem').filter({ hasText: 'fixture.csv' });
        const runEvidence = await getHub(`n8n/workflows/${nativeDraft.id}/executions/${externalRun.executionId}`);
        const csv = runEvidence.result.artifacts.find(item => item.name === 'fixture.csv');
        assert.equal(csv.mimeType, 'text/csv');
        for (const value of [csv.name, csv.mimeType, csv.nodeName, `.${csv.extension}`, csv.size]) {
          if (value !== null) assert.ok((await artifact.innerText()).includes(String(value)));
        }
        await assertPrivate();
        assert.deepEqual(requests, { refreshes: 0, failures: 0 });
        await page.evaluate(() => window.scrollTo(0, 0));
        const executionShot = await page.screenshot({ fullPage: true, animations: 'disabled' });
        await mkdir(screenshotFolder, { recursive: true });
        await writeFile(new URL('n8n-workflow-live.png', screenshotFolder), graphShot);
        await writeFile(new URL('n8n-execution-live.png', screenshotFolder), executionShot);
        console.log('Built UI: automatic inventory/version/run refresh, graph and result DOM, and two sanitized screenshots verified.');
      }
    } finally {
      await viewer?.browser.close();
      await hub.close();
      await rm(hubDirectory, { recursive: true, force: true });
    }
    await verifyDelegatedActions({ request, base, config, directory, emit });
    await route('POST', '/refresh');
    const online = await route('GET', '');
    const inspected = await route('GET', workflowPath);
    assert.ok(inspected.workflow.controls.includes('publish'));
    await stop();
    const retainedFile = await readFile(join(directory, 'n8n-observations.sqlite'));
    for (const value of [marker, apiKey, mcpToken]) assert.ok(!retainedFile.includes(value));
    docker('stop', name);
    runningContainer = false;
    stop = startObserver({ directory, emit });
    const offline = await eventually(async () => {
      const inventory = await route('GET', '');
      return inventory.connection.state === 'unavailable' && inventory;
    });
    assert.equal(offline.observationState, 'offline');
    assert.equal(offline.connection.instanceId, online.connection.instanceId);
    assert.ok(Date.parse(offline.observedAt) >= Date.parse(online.observedAt));
    assert.ok(offline.workflows.some(item => item.id === workflow.id));
    assert.ok(offline.workflows.every(item => !item.controls.length && !item.latestExecution?.controls.length));
    const cachedWorkflow = await route('GET', workflowPath);
    assert.equal(cachedWorkflow.observationState, 'offline');
    assert.equal(cachedWorkflow.observedAt, inspected.observedAt);
    assert.deepEqual(cachedWorkflow.graph, inspected.graph);
    assert.deepEqual(cachedWorkflow.workflow.controls, []);
    const cachedRun = await route('GET', runPath);
    assert.equal(cachedRun.instanceId, offline.connection.instanceId);
    assert.equal(cachedRun.observationState, 'offline');
    assert.equal(cachedRun.observedAt, receipt.observedAt);
    assert.equal(cachedRun.execution.status, 'success');
    assert.deepEqual(cachedRun.execution.controls, []);
    assert.deepEqual(cachedRun.result, receipt.result);
    const cachedVersion = await route('GET', `${workflowPath}/versions/${initialVersion}`);
    assert.equal(cachedVersion.observationState, 'offline');
    assert.deepEqual(cachedVersion.graph, historical.graph);
    console.log('Offline restart preserved redacted inventory, versions, graph and previously inspected execution evidence; all controls withheld.');
  } finally {
    await stop();
    await rm(directory, { recursive: true, force: true });
  }
  console.log('Isolated n8n 2.50.9: API discovery, native MCP, version history, DST, native timer, authenticated result/artifact/error projection, redacted events, publish, run, retry, stop, and unpublish verified.');
} finally {
  if (runningContainer) try { docker('stop', name); } catch { /* The disposable container may already be gone. */ }
}

// Exercise an opt-in control grant against the same disposable n8n deployment.
// This uses a separate Studio key and a temporary author registry.
async function verifyDelegatedActions({ request, base, config, directory, emit }) {
  const { createAuthor } = await import('../hub/author/service.mjs');
  const { enrollAuthor } = await import('../hub/author/enrollment.mjs');
  const { enrolledProviders } = await import('../hub/author/providers.mjs');
  const key = (await request('/rest/api-keys', { editor: true, method: 'POST', body: {
    label: 'Delegated operations fixture', expiresAt: Math.floor(Date.now() / 1000) + 3600,
    scopes: ['workflow:create', 'workflow:read', 'workflow:activate', 'workflow:deactivate',
      'execution:read', 'execution:list', 'execution:stop'],
  } })).data.rawApiKey;
  const assignments = { HUB_AUTHOR_N8N_URL: base, HUB_AUTHOR_N8N_CONTAINER: name, HUB_AUTHOR_N8N_API_KEY: key };
  const prior = Object.entries(assignments).map(([field]) => [field, process.env[field]]);
  Object.assign(process.env, assignments);
  try {
    const created = await request('/api/v1/workflows', { method: 'POST', body: {
      name: 'Delegated run', nodes: [
        node('Schedule', 'scheduleTrigger', { rule: { interval: [{ field: 'cronExpression', expression: '0 0 1 1 *' }] } }, 0),
        node('Wait', 'wait', { resume: 'timeInterval', amount: 4, unit: 'minutes' }, 200),
      ], connections: { Schedule: { main: [[{ node: 'Wait', type: 'main', index: 0 }]] } }, settings: { timezone: 'Etc/UTC' },
    } });
    const { id } = created;
    const path = '/api/v1/workflows/' + id;
    await request('/rest/mcp/workflows/toggle-access', { editor: true, method: 'PATCH', body: { workflowIds: [id], availableInMCP: true } });
    const { versionId } = await request(path);
    await request(path + '/publish', { method: 'POST', body: { versionId } });
    await eventually(async () => (await request(path)).activeVersionId === versionId);
    const scope = { workflowId: id, versionId, instanceId: config.instanceId };
    await enrollAuthor({ id: 'fixture', directory, tokenPath: join(directory, 'fixture.token') });
    const client = createAuthor();
    const send = (suffix, body, role = 'ui') => client.authorRoute({
      directory, emit, method: body ? 'POST' : 'GET', path: '/api/author/' + suffix, body, role,
      query: new URLSearchParams(suffix === 'provider-grants' && !body ? scope : {}),
      provider: role === 'ui' ? undefined : async () => (await enrolledProviders(directory)).get(role),
    });
    const grant = async (granted, controls) => send('provider-grants', { ...scope, providerId: 'fixture',
      granted, controls, expectedRevision: (await send('provider-grants')).revision });
    const operate = body => send('controls/' + id, body, 'provider:fixture');
    await grant(true, false);
    await assert.rejects(operate(), { status: 403 });
    await grant(true, true);
    const act = async (action, executionId) => {
      const { actions, revision } = await operate();
      assert.ok(actions.includes(action));
      const input = { commandId: randomUUID(), action, revision, ...(executionId && { executionId }) };
      const receipt = await operate(input);
      assert.equal(receipt.status, 'accepted');
      assert.deepEqual(await operate(input), receipt);
      return receipt;
    };
    const { executionId } = await act('start');
    const status = async () => (await request('/api/v1/executions/' + executionId + '?includeData=false')).status;
    await eventually(async () => (await status()) === 'waiting');
    await act('stop', executionId);
    assert.equal(await status(), 'canceled');
    await act('pause');
    assert.equal((await request(path)).activeVersionId, null);
    await act('resume');
    assert.equal((await request(path)).activeVersionId, versionId);
    const page = await request('/api/v1/executions?workflowId=' + id);
    assert.deepEqual(page.data.map(run => run.id), [executionId]);
    await grant(false, false);
    await assert.rejects(operate(), { status: 404 });
    console.log('Verified one scoped execution, cancellation, trigger pause, same-version restoration, replay and revocation.');
  } finally {
    for (const [field, value] of prior) {
      if (value === undefined) delete process.env[field];
      else process.env[field] = value;
    }
  }
}
