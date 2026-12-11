import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { api, configuration, mcpTool, mcpTools, withMCP } from '../hub/n8n/client.mjs';
import * as n8n from '../hub/n8n/service.mjs';
import { startHub } from '../hub/service.mjs';

const project = `automation-hub-observer-check-${randomBytes(8).toString('hex')}`;
const container = `${project}-n8n-1`;
const volume = `${project}_data`;
const engine = fileURLToPath(new URL('../engine/', import.meta.url));
const options = { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 120_000 };
const docker = (...args) => execFileSync('docker', args, options).trim();
const inspect = () => JSON.parse(docker('inspect', '--type=container', container))[0];

async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

function keyFingerprint() {
  return docker('exec', container, 'node', '-e', `
    const { encryptionKey } = JSON.parse(require('node:fs').readFileSync('/home/node/.n8n/config', 'utf8'));
    if (!encryptionKey) process.exit(1);
    console.log(require('node:crypto').createHash('sha256').update(encryptionKey).digest('hex'));
  `);
}

async function fixtureCredentials(base) {
  let cookie;
  // Editor bootstrap is used only on this disposable instance. Users create keys in n8n's settings.
  const editor = async (path, method = 'GET', body) => {
    const headers = { 'browser-id': project, 'Content-Type': 'application/json', Connection: 'close', ...(cookie ? { Cookie: cookie } : {}) };
    const response = await fetch(`${base}/rest/${path}`, {
      method, headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10_000),
    }).catch(cause => { throw new Error(`Fixture n8n request failed: ${method} ${path}`, { cause }); });
    if (!cookie) cookie = response.headers.get('set-cookie')?.split(';')[0];
    assert.ok(response.ok, `${method} fixture ${path} returned HTTP ${response.status}`);
    return response.status === 204 ? null : (await response.json()).data;
  };
  await editor('owner/setup', 'POST', {
    email: 'observer@example.invalid', firstName: 'Observer', lastName: 'Fixture',
    password: `A1!${randomBytes(24).toString('hex')}`,
  });
  assert.ok(cookie);
  const key = async (label, scopes) => {
    const { rawApiKey } = await editor('api-keys', 'POST', {
      label, scopes, expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    assert.ok(rawApiKey);
    return rawApiKey;
  };
  const observerKey = await key('Disposable observer', ['workflow:list', 'workflow:read', 'execution:list', 'execution:read']);
  const seedKey = await key('Disposable n8n fixture setup', ['workflow:create', 'workflow:update', 'workflow:activate']);
  await editor('mcp/settings', 'PATCH', { mcpAccessEnabled: true });
  const { apiKey: mcpToken } = await editor('mcp/api-key');
  assert.ok(mcpToken);
  return {
    observerKey, seedKey, mcpToken,
    expose: id => editor('mcp/workflows/toggle-access', 'PATCH', { workflowIds: [id], availableInMCP: true }),
  };
}

async function main() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const instanceTimezone = 'America/Chicago';
  const cloud = process.argv.includes('--cloud');
  const cloudProfile = cloud ? ['-f', join(engine, '../cloud/compose.yaml')] : [];
  const directory = await mkdtemp(join(tmpdir(), 'hub-engine-observer-'));
  let gatewayPort, publicMcp = '0';
  if (cloud) {
    gatewayPort = await freePort();
    const override = join(directory, 'loopback.yaml');
    await writeFile(override, `services:\n  gateway:\n    ports: !override ["127.0.0.1:${gatewayPort}:443"]\n`);
    cloudProfile.push('-f', join(engine, '../cloud/ingress.yaml'), '-f', override);
  }
  const runnerSecret = randomBytes(32).toString('hex');
  const compose = (...args) => execFileSync('docker', ['compose', '-p', project, '-f', join(engine, 'compose.yaml'), ...cloudProfile, ...args], {
    ...options, env: { ...process.env, HUB_ENGINE_PORT: String(port), HUB_ENGINE_TIMEZONE: instanceTimezone, HUB_RUNNER_SECRET: runnerSecret,
      HUB_PUBLIC_HOST: 'localhost', HUB_PUBLIC_MCP: publicMcp },
  });
  const endpoint = docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}');
  assert.ok(endpoint.startsWith('unix://') && (!process.env.DOCKER_HOST || process.env.DOCKER_HOST.startsWith('unix://')),
    'Run the live check only against a local Docker Unix socket.');
  docker('info', '--format', '{{.ServerVersion}}');
  for (const image of compose('config', '--images').trim().split('\n')) docker('image', 'inspect', '--format', '{{.Id}}', image);
  assert.ok(!docker('volume', 'ls', '--format', '{{.Name}}').split('\n').includes(volume));
  assert.ok(!docker('container', 'ls', '-a', '--format', '{{.Names}}').split('\n').includes(container));
  const start = () => compose('up', '-d', '--wait', '--wait-timeout', '80', '--pull', 'never');
  let hub;
  try {
    start();
    const original = inspect();
    assert.equal(original.HostConfig.RestartPolicy.Name, 'unless-stopped');
    assert.deepEqual(original.NetworkSettings.Ports, {
      '5678/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }],
    });
    assert.deepEqual(original.Mounts.map(({ Type, Name, Destination }) => [Type, Name, Destination]), [
      ['volume', volume, '/home/node/.n8n'],
    ]);
    const originalKey = keyFingerprint();
    const { observerKey, seedKey, mcpToken, expose } = await fixtureCredentials(base);
    const defaults = parseEnv(await readFile(join(engine, 'service.env.example'), 'utf8'));
    const env = { ...defaults, HUB_N8N_URL: base, HUB_N8N_API_KEY: observerKey,
      HUB_N8N_TIMEZONE: instanceTimezone, HUB_N8N_SCHEDULE_VERSION: '2.50.9' };
    const observer = configuration(env);
    const seed = configuration({ HUB_N8N_URL: base, HUB_N8N_API_KEY: seedKey, HUB_N8N_MCP_TOKEN: mcpToken });
    Object.assign(process.env, env);
    hub = await startHub({ directory, port: 0, modules: { n8n } });
    const token = (await readFile(join(directory, 'ui.token'), 'utf8')).trim();
    const route = async (path, method = 'GET') => {
      const response = await fetch(`${hub.origin}/api/n8n${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, Connection: 'close' }, signal: AbortSignal.timeout(15_000),
      }).catch(cause => { throw new Error(`Fixture Hub request failed: ${method} ${path}`, { cause }); });
      const result = await response.json();
      assert.ok(response.ok, `${method} ${path}: ${result.error ?? response.status}`);
      return result;
    };
    const initial = await route('/refresh', 'POST');
    assert.equal(initial.connection.state, 'ready');
    assert.equal(initial.capabilities.api.state, 'ready');
    assert.equal(initial.capabilities.mcp.state, 'unconfigured');
    assert.ok(initial.capabilities.api.operations.includes('getWorkflows'));
    assert.ok(initial.capabilities.api.operations.includes('getExecutions'));
    assert.ok(!initial.capabilities.api.operations.includes('publishWorkflow'));
    assert.deepEqual(initial.workflows, []);
    await assert.rejects(api(observer, '/workflows', { method: 'POST', body: {} }), { code: 'N8N_AUTH' });
    if (process.argv.includes('--clients')) {
      const { verifyEngineClients } = await import('./engine-clients.mjs');
      await verifyEngineClients(port, mcpToken);
      assert.deepEqual((await route('/refresh', 'POST')).workflows, []);
    }

    const trigger = { id: 'schedule', name: 'Schedule', type: 'n8n-nodes-base.scheduleTrigger',
      typeVersion: 1, position: [0, 0], parameters: { rule: { interval: [{ field: 'cronExpression', expression: '0 0 * * *' }] } } };
    const data = { id: 'data', name: 'Published output', type: 'n8n-nodes-base.set',
      typeVersion: 1, position: [200, 0], parameters: { values: { number: [{ name: 'count', value: 42 }] } } };
    const workflow = (name, node, settings = {}) => ({ name, nodes: [trigger, node],
      connections: { Schedule: { main: [[{ node: node.name, type: 'main', index: 0 }]] } },
      settings });
    const firstWorkflow = workflow('Executed fixture', { ...data, name: 'Executed output' });
    if (cloud) {
      const js = { id: 'js', name: 'JavaScript', type: 'n8n-nodes-base.code', typeVersion: 2, position: [200, 0],
        parameters: { language: 'javaScript', jsCode: 'return [{json:{count:21}}];' } };
      const python = { ...js, id: 'python', name: 'Executed output', position: [400, 0],
        parameters: { language: 'pythonNative', pythonCode: 'return [{"json":{"count":_items[0]["json"]["count"] * 2}}]' } };
      const webhook = { id: 'webhook', name: 'Webhook', type: 'n8n-nodes-base.webhook', typeVersion: 2,
        webhookId: 'cloud-output', position: [0, 200], parameters: {path: 'cloud-output', responseMode: 'lastNode', options: {}} };
      firstWorkflow.nodes = [trigger, webhook, js, python];
      firstWorkflow.connections.Webhook = {main: [[{node: js.name, type: 'main', index: 0}]]};
      firstWorkflow.connections.Schedule.main[0][0].node = js.name;
      firstWorkflow.connections.JavaScript = {main: [[{node: python.name, type: 'main', index: 0}]]};
    }
    const executed = await api(seed, '/workflows', { method: 'POST', body: firstWorkflow });
    const workflowPath = `/workflows/${encodeURIComponent(executed.id)}`;
    const publish = versionId => api(seed, `${workflowPath}/publish`, { method: 'POST', body: { versionId } });
    const update = body => api(seed, `${workflowPath}?publishIfActive=false`, { method: 'PUT', body });
    await publish(executed.versionId);
    await expose(executed.id);
    if (cloud) {
      const caFile = join(directory, 'gateway-ca.pem');
      await writeFile(caFile, docker('exec', `${project}-gateway-1`, 'cat', '/data/caddy/pki/authorities/local/root.crt'));
      const tlsRequest = (path, { mcp = false, bearer = '' } = {}) => {
        const args = ['--noproxy', '*', '--silent', '--show-error', '--max-time', '35', '--cacert', caFile,
          '-w', '\n%{http_code}', `https://localhost:${gatewayPort}${path}`];
        if (mcp) args.push('-H', 'Content-Type: application/json', '-H', 'Accept: application/json, text/event-stream',
          '--data', JSON.stringify({jsonrpc:'2.0', id:1, method:'initialize', params: {
            protocolVersion: '2025-03-26', capabilities:{}, clientInfo:{name:'cloud-check',version:'1'}}}), '--config', '-');
        const output = execFileSync('curl', args, {encoding:'utf8', input: bearer ? `header = "Authorization: Bearer ${bearer}"\n` : ''});
        const lastLine = output.lastIndexOf('\n');
        return {status: Number(output.slice(lastLine + 1)), body: output.slice(0, lastLine)};
      };
      for (const path of ['/', '/rest/settings', '/api/v1/workflows', '/api/workers/health', '/mcp-server/http']) {
        assert.equal(tlsRequest(path).status, 404);
      }
      const effect = tlsRequest('/webhook/cloud-output');
      assert.equal(effect.status, 200);
      assert.equal(JSON.parse(effect.body).count, 42);
      publicMcp = '1';
      compose('up', '-d', '--wait', '--pull', 'never', 'gateway');
      assert.equal(tlsRequest('/mcp-server/http', {mcp:true}).status, 401);
      const authorized = tlsRequest('/mcp-server/http', {mcp:true, bearer:mcpToken});
      assert.equal(authorized.status, 200);
      assert.match(authorized.body, /serverInfo/);
      console.log('Private TLS gateway returned webhook output 42, denied editor/Hub routes, and admitted native MCP only with opt-in and a valid bearer.');
    }
    const run = await withMCP(seed, async rpc => {
      const tools = await mcpTools(rpc);
      assert.ok(tools.get('execute_workflow')?.properties?.executionMode);
      return mcpTool(rpc, 'execute_workflow', {
        workflowId: executed.id, executionMode: 'production', triggerNodeName: trigger.name,
      });
    });
    assert.ok(run.executionId);
    const executionId = encodeURIComponent(run.executionId);
    const runPath = `${workflowPath}/executions/${executionId}`;
    let status;
    for (let attempt = 0; attempt < (cloud ? 240 : 40) && !['success', 'error'].includes(status); attempt++) {
      status = (await api(observer, `/executions/${executionId}`)).status;
      await delay(250);
    }
    assert.equal(status, 'success');
    if (cloud) {
      const result = await api(observer, `/executions/${executionId}?includeData=true`);
      const steps = result.data.resultData.runData;
      assert.equal(steps.JavaScript[0].data.main[0][0].json.count, 21);
      assert.equal(steps['Executed output'][0].data.main[0][0].json.count, 42);
      console.log('Native execution returned JavaScript 21 and Python 42 on the external runner sidecar.');
    }
    const published = await update(workflow('Published fixture', data));
    await publish(published.versionId);
    const draft = await update(workflow('Current fixture draft', { ...data, name: 'Draft output' }));
    assert.equal(new Set([draft.versionId, published.versionId, executed.versionId]).size, 3);

    const reconcile = async (currentVersion, expectedTimezone) => {
      const list = await route('/refresh', 'POST');
      assert.equal(list.observationState, 'observed');
      assert.deepEqual(list.workflows.map(item => item.id), [executed.id]);
      const detail = await route(workflowPath);
      assert.equal(detail.workflow.versionId, currentVersion);
      assert.equal(detail.workflow.activeVersionId, published.versionId);
      assert.deepEqual(detail.workflow.controls, []);
      assert.ok(detail.graph.nodes.some(node => node.name === 'Draft output'));
      assert.equal(detail.schedules.versionId, published.versionId);
      assert.equal(detail.schedules.timezone, expectedTimezone);
      assert.equal(detail.schedules.upcoming.state, 'projected');
      const [next] = detail.schedules.upcoming.entries;
      assert.equal(next?.timezone, expectedTimezone);
      const localHour = new Intl.DateTimeFormat('en', { timeZone: expectedTimezone, hour: '2-digit', hourCycle: 'h23' });
      assert.equal(localHour.format(new Date(next.start)), '00');
      const version = await route(`${workflowPath}/versions/${encodeURIComponent(published.versionId)}`);
      assert.ok(version.graph.nodes.some(node => node.name === 'Published output'));
      const receipt = await route(runPath);
      assert.equal(receipt.execution.status, 'success');
      assert.equal(receipt.execution.versionId, executed.versionId);
      assert.ok(receipt.graph.nodes.some(node => node.name === 'Executed output'));
      assert.deepEqual(receipt.execution.controls, []);
    };
    await reconcile(draft.versionId, instanceTimezone);
    const override = await update(workflow('Current fixture draft', { ...data, name: 'Draft output' }, { timezone: 'Etc/UTC' }));
    await reconcile(override.versionId, 'Etc/UTC');
    compose('restart', 'n8n');
    start();
    assert.equal(inspect().Id, original.Id);
    await reconcile(override.versionId, 'Etc/UTC');
    compose('down', '--timeout', '10');
    assert.equal(docker('volume', 'inspect', '--format', '{{.Name}}', volume), volume);
    start();
    assert.notEqual(inspect().Id, original.Id);
    assert.equal(keyFingerprint(), originalKey);
    await reconcile(override.versionId, 'Etc/UTC');
    console.log('Verified read-only discovery, current/published/executed graphs, published timezone, native execution, and workflow/run/key persistence.');
  } finally {
    try { await hub?.close(); } finally {
      try { compose('down', '--volumes', '--timeout', '10'); } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
}

await main();
