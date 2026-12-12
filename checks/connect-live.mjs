import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { readScopes } from '../hub/connect/scopes.mjs';
import { createConnectRoute } from '../hub/connect/service.mjs';
import { startHub } from '../hub/service.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const project = `automation-hub-connect-check-${randomBytes(8).toString('hex')}`;
const commandOptions = { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 120_000 };
const { PATH, HOME, DOCKER_CONFIG, DOCKER_HOST, DOCKER_CONTEXT } = process.env;
const ambient = Object.fromEntries(Object.entries({ PATH, HOME, DOCKER_CONFIG, DOCKER_HOST, DOCKER_CONTEXT })
  .filter(([, value]) => value !== undefined));
const docker = (args, env = ambient) => {
  try {
    return execFileSync('docker', args, { ...commandOptions, env }).trim();
  } catch {
    throw new Error(`Docker ${args.slice(0, 2).join(' ')} failed for the isolated connection check.`);
  }
};

async function freePort() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function request(origin, path, roleToken, body = undefined) {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${roleToken}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, body: await response.json() };
}

async function verifyReload(directory, token, workflowId) {
  const child = spawn(process.execPath, ['--import', './mac/service-environment.mjs', './hub/service.mjs'], {
    cwd: root, stdio: 'ignore', env: { ...ambient, HUB_DATA_DIR: directory, HUB_PORT: '0' },
  });
  const exited = once(child, 'exit');
  try {
    let endpoint;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (child.exitCode !== null) throw new Error('The restarted Hub could not load the saved settings.');
      endpoint = await readFile(join(directory, 'endpoint.json'), 'utf8').catch(() => null);
      if (endpoint) break;
      await delay(100);
    }
    assert.ok(endpoint, 'restarted Hub publishes its endpoint');
    const { origin } = JSON.parse(endpoint);
    const result = await request(origin, '/api/n8n/refresh', token, {});
    assert.equal(result.status, 200);
    assert.equal(result.body.connection.state, 'ready');
    assert.equal(result.body.capabilities.mcp.state, 'ready');
    assert.ok(result.body.capabilities.mcp.tools.includes('execute_workflow'));
    assert.ok(result.body.workflows.every(workflow => workflow.controls.length === 0));
    assert.deepEqual(result.body.workflows.map(workflow => workflow.id), [workflowId]);
    const detail = await request(origin, `/api/n8n/workflows/${encodeURIComponent(workflowId)}`, token);
    assert.equal(detail.status, 200);
    const { schedules, workflow } = detail.body;
    assert.deepEqual(detail.body.graph.nodes.map(node => node.name), ['Schedule', 'Webhook', 'Review']);
    assert.equal(schedules.versionId, workflow.activeVersionId);
    assert.equal(schedules.upcoming.state, 'projected');
    assert.equal(schedules.upcoming.entries.length, 6);
    let previous;
    for (const entry of schedules.upcoming.entries) {
      assert.equal(entry.workflowId, workflowId);
      assert.equal(entry.source, 'n8n_schedule_projection');
      const start = Date.parse(entry.start);
      assert.ok(Number.isFinite(start));
      if (previous !== undefined) assert.equal(start - previous, 3_600_000);
      previous = start;
    }
    let run;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const current = await request(origin, `/api/n8n/workflows/${encodeURIComponent(workflowId)}`, token);
      run = current.body.executions?.find(execution => execution.mode === 'webhook' && execution.status === 'success');
      if (run) break;
      await delay(100);
    }
    assert.ok(run, 'read-only connection can list the completed native run');
    const execution = await request(origin, `/api/n8n/workflows/${encodeURIComponent(workflowId)}/executions/${encodeURIComponent(run.id)}`, token);
    assert.equal(execution.status, 200);
    assert.equal(execution.body.execution.workflowId, workflowId);
    assert.ok(execution.body.graph.nodes.some(node => node.name === 'Review'));
    assert.ok(execution.body.result.nodes.some(node => node.name === 'Review'));
    assert.equal((await request(origin, '/api/connect/status', token)).body.state, 'configured');
    if (process.argv.includes('--browser')) {
      const { verifyVisualizer } = await import('./connect-ui.mjs');
      await verifyVisualizer(origin, token, workflow.name, run.id);
    }
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
}

async function main() {
  const context = DOCKER_CONTEXT;
  const endpoint = (!context && DOCKER_HOST) || docker(['context', 'inspect', ...(context ? [context] : []),
    '--format', '{{.Endpoints.docker.Host}}']);
  assert.match(endpoint, /^unix:\/\/\//, 'the live check requires local Docker');
  const port = await freePort();
  const compose = (...args) => docker(['compose', '-p', project, '-f', join(root, 'engine', 'compose.yaml'), ...args],
    { ...ambient, HUB_ENGINE_PORT: String(port), HUB_ENGINE_TIMEZONE: 'Etc/UTC' });
  const origin = `http://127.0.0.1:${port}`;
  docker(['image', 'inspect', '--format', '{{.Id}}', compose('config', '--images')]);
  assert.ok(!docker(['volume', 'ls', '--format', '{{.Name}}']).split('\n').includes(`${project}_data`));
  assert.ok(!docker(['container', 'ls', '-a', '--format', '{{.Names}}']).split('\n').includes(`${project}-n8n-1`));
  const directory = await mkdtemp(join(root, 'checks', '.connect-live-'));
  const settings = join(directory, 'service.env');
  const original = '# Existing private settings\nHUB_TEST_SETTING="keep # exactly"\nHUB_N8N_API_KEY=';
  let hub, started;
  try {
    await writeFile(settings, original, { mode: 0o600 });
    started = true;
    compose('up', '-d', '--wait', '--wait-timeout', '80', '--pull', 'never');
    let cookie;
    // Editor endpoints provision only the disposable proof's owner and keys.
    const editor = async (path, method, body) => {
      const response = await fetch(`${origin}/rest/${path}`, {
        method, body: body === undefined ? undefined : JSON.stringify(body),
        headers: { 'browser-id': project, 'Content-Type': 'application/json', Connection: 'close', ...(cookie && { Cookie: cookie }) },
        redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      cookie ??= response.headers.get('set-cookie')?.split(';')[0];
      assert.ok(response.ok, `Fixture editor ${path} returned ${response.status}`);
      return response.status === 204 ? null : (await response.json()).data;
    };
    await editor('owner/setup', 'POST', {
      email: 'connect-check@example.invalid', firstName: 'Connect', lastName: 'Fixture',
      password: `A1!${randomBytes(24).toString('hex')}`,
    });
    const makeKey = async (label, scopes) => (await editor('api-keys', 'POST', {
      label, scopes, expiresAt: Math.floor(Date.now() / 1000) + 3600,
    })).rawApiKey;
    const readKey = await makeKey('Connect read', readScopes);
    const incomplete = await makeKey('Connect missing scope', readScopes.slice(0, -1));
    const excessive = await makeKey('Connect excess scope', [...readScopes, 'workflow:create']);
    const n8n = await import('../hub/n8n/service.mjs');
    const connectRoute = createConnectRoute({ project, env: ambient });
    hub = await startHub({ directory, port: 0, modules: { connect: { connectRoute }, n8n } });
    const getToken = role => readFile(join(directory, `${role}.token`), 'utf8');
    const token = await getToken('ui');
    const send = async (path, status, body, bearer = token) => {
      const result = await request(hub.origin, `/api/connect/${path}`, bearer, body);
      assert.equal(result.status, status, `${path}: ${result.body.code ?? result.body.state}`);
      for (const value of [readKey, incomplete, excessive]) {
        assert.ok(value && !JSON.stringify(result.body).includes(value), 'the receipt must not echo a credential');
      }
      return result.body;
    };
    assert.equal((await send('status', 200)).editorUrl, origin);
    const { revision } = await send('status', 200);
    await send('save', 403, { revision, readKey }, await getToken('reporter'));
    await send('save', 401, { revision, readKey }, 'unknown-session');
    const save = (status, fields) => send('save', status, { revision, readKey, ...fields });
    assert.equal((await save(400, { origin: 'http://127.0.0.1:5678' })).code, 'connect_fields');
    const missingScope = await save(422, { readKey: incomplete });
    assert.equal(missingScope.code, 'connect_read_scopes');
    assert.match(missingScope.error, /Enable execution:read/);
    const excessScope = await save(422, { readKey: excessive });
    assert.equal(excessScope.code, 'connect_read_scopes');
    assert.match(excessScope.error, /Clear every scope outside the four/);
    assert.equal((await readFile(settings, 'utf8')) === original, true, 'rejected saves preserve settings');
    const edited = `${original}\n# Operator edit after form opened\n`;
    await writeFile(settings, edited);
    assert.equal((await save(409)).code, 'connect_stale');
    const second = await send('status', 200);
    const body = { revision: second.revision, readKey };
    const outcomes = await Promise.all(Array.from({ length: 2 }, () => request(hub.origin, '/api/connect/save', token, body)));
    assert.deepEqual(outcomes.map(result => result.status).sort(), [200, 409]);
    assert.equal(outcomes.find(result => result.status === 409).body.code, 'connect_stale');
    assert.deepEqual(outcomes.find(result => result.status === 200).body, { state: 'restart_required', restartRequired: true });
    const text = await readFile(settings, 'utf8');
    assert.ok(text.startsWith(edited));
    const values = parseEnv(text);
    assert.equal(values.HUB_TEST_SETTING, 'keep # exactly');
    assert.equal(values.HUB_N8N_URL, origin);
    assert.equal(values.HUB_N8N_SCHEDULE_VERSION, '2.50.9');
    assert.ok(values.HUB_N8N_API_KEY === readKey);
    assert.doesNotMatch(text, /HUB_AUTHOR_N8N|HUB_N8N_MCP|HUB_N8N_CONTROLS/);
    assert.equal((await stat(settings)).mode & 0o7777, 0o600);
    assert.ok(!(await readdir(directory)).some(name => name.startsWith('.service.env-connect-')));
    const pending = await send('status', 200);
    assert.equal(pending.state, 'restart_required');
    assert.equal((await send('save', 409, { revision: pending.revision, readKey })).code, 'connect_configured');
    assert.notEqual((await request(hub.origin, '/api/n8n', token)).body.connection.state, 'ready');
    await hub.close();
    hub = undefined;
    await editor('mcp/settings', 'PATCH', { mcpAccessEnabled: true });
    const { apiKey: mcpToken } = await editor('mcp/api-key', 'GET');
    assert.equal(typeof mcpToken, 'string');
    if (process.argv.includes('--codex')) {
      const { verifyEngineClients } = await import('./engine-clients.mjs');
      await verifyEngineClients(port, mcpToken, { codexOnly: true });
    }
    if (process.argv.includes('--browser')) {
      const { chromium } = await import('playwright');
      const browser = await chromium.launch();
      try {
        const context = await browser.newContext({ extraHTTPHeaders: { 'browser-id': project } });
        const split = cookie.indexOf('=');
        await context.addCookies([{ name: cookie.slice(0, split), value: cookie.slice(split + 1), url: origin }]);
        const page = await context.newPage();
        await page.goto(`${origin}/settings/mcp`);
        await page.getByText('Connection details', { exact: true }).waitFor({ timeout: 10000 });
        assert.equal(new URL(page.url()).pathname, '/settings/mcp');
      } finally {
        await browser.close();
      }
    }
    const mcpRoute = createConnectRoute({ project, env: { ...ambient, ...values } });
    hub = await startHub({ directory, port: 0, modules: { connect: { connectRoute: mcpRoute } } });
    const mcpStatus = await send('mcp', 200);
    assert.equal(mcpStatus.state, 'ready');
    assert.deepEqual(await send('mcp', 200, { revision: mcpStatus.revision, mcpToken }), { state: 'restart_required' });
    await hub.close();
    hub = undefined;
    const mcpSaved = parseEnv(await readFile(settings, 'utf8'));
    assert.ok(mcpSaved.HUB_N8N_MCP_TOKEN === mcpToken);
    assert.deepEqual(Object.keys(mcpSaved).filter(key => !Object.hasOwn(values, key)), ['HUB_N8N_MCP_TOKEN']);

    // Load a fixture through n8n's CLI, against the stopped disposable project.
    // The wizard and restarted Hub have read-only Public API access and native MCP discovery.
    const workflowId = randomBytes(8).toString('hex');
    const fixturePath = join(directory, 'workflow.json');
    const containerPath = '/home/node/.n8n/connect-fixture.json';
    await writeFile(fixturePath, JSON.stringify({
      id: workflowId,
      name: 'Hourly connection fixture',
      active: false,
      nodes: [
        {
          id: 'b7c0769c-2d23-43a2-98c3-8940a6c13415', name: 'Schedule', type: 'n8n-nodes-base.scheduleTrigger',
          position: [0, 0], typeVersion: 1.3, parameters: { rule: { interval: [{ field: 'hours', hoursInterval: 1 }] } },
        },
        {
          id: 'f7b7bef5-556c-4f4d-8ad7-837cc04224c8', name: 'Webhook', type: 'n8n-nodes-base.webhook',
          position: [0, 200], typeVersion: 2, webhookId: 'b186a38f-b7b3-44a9-97df-998e5dcf065e',
          parameters: { httpMethod: 'GET', path: project, responseMode: 'onReceived' },
        },
        { id: '98e785ca-f39c-4b09-91aa-569593096f9f', name: 'Review', type: 'n8n-nodes-base.noOp', position: [240, 200], typeVersion: 1, parameters: {} },
      ],
      connections: { Webhook: { main: [[{ node: 'Review', type: 'main', index: 0 }]] } },
      settings: { timezone: 'Etc/UTC', saveDataSuccessExecution: 'all' },
    }), { mode: 0o644 });
    docker(['cp', fixturePath, `${project}-n8n-1:${containerPath}`]);
    compose('stop', 'n8n');
    compose('run', '--rm', '--no-deps', 'n8n', 'import:workflow', `--input=${containerPath}`);
    compose('run', '--rm', '--no-deps', 'n8n', 'publish:workflow', `--id=${workflowId}`);
    compose('up', '-d', '--wait', '--wait-timeout', '80', '--pull', 'never');
    const connect = { headers: { Connection: 'close' }, redirect: 'error', signal: AbortSignal.timeout(10_000) };
    const ready = await fetch(`${origin}/healthz/readiness`, connect);
    assert.equal(ready.status, 200);
    await ready.arrayBuffer();
    const trigger = await fetch(`${origin}/webhook/${project}`, connect);
    assert.equal(trigger.status, 200);
    await trigger.arrayBuffer();
    await verifyReload(directory, token, workflowId);
    console.log('Isolated Compose: exact read-only scopes, role restrictions, stale and competing saves, private settings, native MCP discovery with controls off, and native graph, schedule and run detail after macOS startup reload passed.');
  } finally {
    try {
      await hub?.close();
    } finally {
      try {
        if (started) compose('down', '--volumes', '--timeout', '10');
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
}

await main();
