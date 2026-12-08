import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import { authorConfig, isolatedN8n } from '../hub/author/n8n.mjs';
import { api, configuration, installedAPI, mcpTool, mcpTools, withMCP } from '../hub/n8n/client.mjs';

const fixture = `automation-hub-author-engine-check-${randomBytes(8).toString('hex')}`;
const container = `${fixture}-n8n-1`;
const volume = `${fixture}_data`;
const engine = fileURLToPath(new URL('../engine/', import.meta.url));
const options = { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 120_000 };
const docker = (...args) => execFileSync('docker', args, options).trim();
const inspect = () => JSON.parse(docker('container', 'inspect', container))[0];
const secret = () => randomBytes(24).toString('hex');

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function keyFingerprint() {
  return docker('exec', container, 'node', '-e', `
    const { encryptionKey } = JSON.parse(require('node:fs').readFileSync('/home/node/.n8n/config', 'utf8'));
    if (!encryptionKey) process.exit(1);
    console.log(require('node:crypto').createHash('sha256').update(encryptionKey).digest('hex'));
  `);
}

async function probeWorkers() {
  const [{ startHub }, workers] = await Promise.all([import('../hub/service.mjs'), import('../hub/workers/service.mjs')]);
  const directory = await mkdtemp(join(tmpdir(), 'hub-engine-workers-'));
  let hub;
  try {
    hub = await startHub({ directory, port: 0, modules: { workers } });
    const url = `http://host.docker.internal:${new URL(hub.origin).port}`;
    const token = role => readFile(join(directory, `${role}.token`), 'utf8');
    const { stdout } = await promisify(execFile)('docker', ['exec', container, 'node', '-e', `
      const [base, runtime, ui] = process.argv.slice(1);
      const get = (path, token, origin) => fetch(base + path, {
        headers: { Authorization: 'Bearer ' + token, ...(origin ? { Origin: base } : {}) },
        redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      Promise.all([
        get('/api/workers/runs', runtime), get('/api/workers/runs', ui),
        get('/api/health', runtime), get('/api/workers/runs', runtime, true),
      ]).then(async ([worker, ...denied]) => {
        console.log(JSON.stringify({ statuses: [worker, ...denied].map(result => result.status), body: await worker.json() }));
      }).catch(() => process.exit(1));
    `, url, await token('runtime'), await token('ui')], { encoding: 'utf8', timeout: 10_000 });
    assert.deepEqual(JSON.parse(stdout), { statuses: [200, 403, 403, 403], body: { runs: [], nextCursor: null } });
    console.log('Docker Desktop reaches the Hub worker API with its runtime bearer; UI token, non-worker route, and Origin header are rejected.');
  } finally {
    await hub?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function probeOpenCode(base, mcpToken) {
  const scratch = await mkdtemp(join(tmpdir(), 'hub-engine-client-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'project');
    await mkdir(home);
    await mkdir(project);
    const template = await readFile(join(engine, 'opencode-mcp.jsonc'), 'utf8');
    await writeFile(join(project, 'opencode.jsonc'), template.replace('http://127.0.0.1:5678', base));
    const env = {
      PATH: process.env.PATH, HOME: home, TMPDIR: scratch,
      XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
      XDG_CACHE_HOME: join(home, 'cache'), XDG_STATE_HOME: join(home, 'state'),
      HUB_N8N_MCP_TOKEN: mcpToken, OPENCODE_PASSWORD: secret(),
    };
    const port = await freePort();
    const server = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(port)],
      { cwd: project, env, stdio: 'ignore' });
    const ready = once(server, 'spawn');
    const closed = once(server, 'close').catch(() => {});
    try {
      await ready;
      const list = cwd => execFileSync('opencode', ['mcp', 'list', '--server', `http://127.0.0.1:${port}`],
        { ...options, cwd, env, timeout: 5_000 });
      // A newly created OpenCode location can initially report an empty or pending catalog.
      let status = '';
      for (let i = 0; i < 50 && !/automation_hub_n8n\s+connected/.test(status); i++) {
        try { status = list(project); } catch { /* The private server may still be starting. */ }
        if (/automation_hub_n8n\s+(?:failed|needs authentication)/.test(status)) break;
        await delay(200);
      }
      assert.match(status, /automation_hub_n8n\s+connected/);
      assert.doesNotMatch(list(home), /automation_hub_n8n/);
    } finally {
      server.kill();
      await closed;
    }
    console.log('OpenCode connects with the fixture project configuration; server absent outside the project.');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function publishThroughHub(env, observer, publicationInstance) {
  const { startHub } = await import('../hub/service.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'hub-engine-author-'));
  let hub;
  try {
    const codex = join(directory, 'codex-fixture');
    const proposal = {
      summary: 'Emit a numeric heartbeat from a scheduled workflow.',
      unsupported: null,
      sdkCode: `
        import { workflow, trigger, node } from '@n8n/workflow-sdk';
        const start = trigger({ type: 'n8n-nodes-base.scheduleTrigger', version: 1.3, config: {
          name: 'Schedule', parameters: { rule: { interval: [{ field: 'cronExpression', expression: '0 0 29 2 *' }] } },
        } });
        const heartbeat = node({ type: 'n8n-nodes-base.set', version: 3.5, config: {
          name: 'Emit heartbeat', parameters: { mode: 'raw', jsonOutput: '{"code":42}', options: {} },
        } });
        export default workflow('hub-engine-proof', 'Hub engine check').add(start).to(heartbeat);
      `,
      fixturePlanJson: JSON.stringify({
        cases: [{ name: 'Scheduled input', input: [{}], http: [], stubs: [] }],
        checks: [{ criterion: 1, case: 'Scheduled input', node: 'Emit heartbeat', field: ['code'], expected: 42, item: 0, output: 0 }],
      }),
    };
    await writeFile(codex, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.env.HUB_AUTHOR_N8N_API_KEY || process.env.HUB_N8N_API_KEY) process.exit(1);
fs.writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], ${JSON.stringify(JSON.stringify(proposal))});
`, { mode: 0o700 });
    Object.assign(process.env, env, { HUB_AUTHOR_CODEX_BIN: codex });
    hub = await startHub({ directory, port: 0 });
    const token = await readFile(join(directory, 'ui.token'), 'utf8');
    const post = async (path, body, status = 200) => {
      const response = await fetch(`${hub.origin}/api/${path}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(120_000),
      });
      const result = await response.json();
      assert.equal(response.status, status, `${path}: ${result.error ?? response.status}`);
      return result;
    };
    const request = await post('author', {
      request: 'On a UTC schedule at midnight on February 29, emit numeric code 42.',
      criteria: ['Output code is exactly the number 42.'],
    });
    const path = `author/${request.id}`;
    const draft = await post(`${path}/draft`);
    assert.equal(draft.status, 'drafted');
    const approval = { approved: true, revision: draft.draft.revision };
    await post(`${path}/publish`, approval, 409);
    const tested = await post(`${path}/test`, { revision: draft.draft.revision });
    assert.equal(tested.status, 'tested', tested.test?.diagnostic);
    assert.ok(tested.test.instanceId);
    assert.ok(tested.test.cases.every(fixture => fixture.instanceId !== publicationInstance));
    assert.deepEqual((await api(observer, '/workflows')).data, [], 'draft and tests never write to the publication engine');
    const published = await post(`${path}/publish`, approval);
    assert.equal(published.status, 'published');
    const snapshot = await post('n8n/refresh');
    assert.equal(snapshot.connection.state, 'ready');
    const [workflow] = snapshot.workflows;
    assert.equal(snapshot.workflows.length, 1);
    assert.equal(workflow.id, published.publication.workflowId);
    assert.equal(workflow.activeVersionId, published.publication.nativeVersionId);
    return published.publication;
  } finally {
    await hub?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function main() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  // The approved alternate-target label is scoped to the disposable proof.
  const override = JSON.stringify({ services: { n8n: { labels: { 'com.automation-hub.author.isolated': 'true' } } } });
  const compose = (...args) => {
    const env = { ...process.env, HUB_ENGINE_PORT: String(port), HUB_ENGINE_TIMEZONE: 'Etc/UTC' };
    return execFileSync('docker', ['compose', '-p', fixture, '-f', join(engine, 'compose.yaml'), '-f', '-', ...args], {
      ...options, env, input: override, stdio: ['pipe', 'pipe', 'pipe'],
    });
  };
  const endpoint = docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}');
  assert.ok(endpoint.startsWith('unix://') && (!process.env.DOCKER_HOST || process.env.DOCKER_HOST.startsWith('unix://')),
    'run the live check only against a local Docker Unix socket');
  docker('info', '--format', '{{.ServerVersion}}');
  const [image] = compose('config', '--images').trim().split('\n');
  docker('image', 'inspect', '--format', '{{.Id}}', image);
  const volumes = docker('volume', 'ls', '--format', '{{.Name}}').split('\n');
  assert.ok(!volumes.includes(volume), 'the isolated fixture starts without a data volume');
  const containers = docker('container', 'ls', '-a', '--format', '{{.Names}}').split('\n');
  assert.ok(!containers.includes(container), 'the isolated fixture starts without a container');
  const start = () => compose('up', '-d', '--wait', '--wait-timeout', '80', '--pull', 'never');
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
    let cookie;
    // Editor endpoints are test-only setup for a random disposable localhost
    // instance. Production onboarding uses the documented browser settings.
    const editor = async (path, method = 'GET', body) => {
      const headers = { 'browser-id': fixture, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) };
      const response = await fetch(base + '/rest/' + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (!cookie) cookie = response.headers.get('set-cookie')?.split(';')[0];
      assert.ok(response.ok, `${method} editor ${path} returned HTTP ${response.status}`);
      return response.status === 204 ? null : (await response.json()).data;
    };
    await editor('owner/setup', 'POST', {
      email: 'engine@example.invalid', firstName: 'Engine', lastName: 'Fixture', password: `A1!${secret()}`,
    });
    assert.ok(cookie);
    const makeKey = async (label, scopes) => {
      const { rawApiKey } = await editor('api-keys', 'POST', {
        label, scopes, expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
      assert.ok(rawApiKey);
      return rawApiKey;
    };
    const readScopes = ['workflow:list', 'workflow:read', 'execution:list', 'execution:read'];
    const observerKey = await makeKey('Engine check observer', [...readScopes, 'credential:list']);
    const authorKey = await makeKey('Engine check author', [
      'workflow:read', 'execution:list', 'execution:read',
      'workflow:create', 'workflow:delete', 'workflow:activate', 'workflow:deactivate',
    ]);
    await editor('mcp/settings', 'PATCH', { mcpAccessEnabled: true });
    const { apiKey: mcpToken } = await editor('mcp/api-key');
    assert.ok(mcpToken);
    const defaults = parseEnv(await readFile(join(engine, 'service.env.example'), 'utf8'));
    const production = authorConfig({ ...defaults, HUB_AUTHOR_N8N_API_KEY: 'placeholder-for-config-check' });
    assert.equal(production?.target, 'production');
    assert.equal(production?.origin, defaults.HUB_N8N_URL);
    const env = {
      ...defaults, HUB_N8N_URL: base, HUB_N8N_API_KEY: observerKey, HUB_N8N_MCP_TOKEN: mcpToken,
      HUB_AUTHOR_N8N_URL: base, HUB_AUTHOR_N8N_API_KEY: authorKey, HUB_AUTHOR_N8N_CONTAINER: container,
    };
    const observer = configuration(env);
    const author = authorConfig(env);
    assert.ok(author);
    assert.equal(authorConfig({ ...env, HUB_AUTHOR_N8N_API_KEY: observerKey }), null);
    const initial = await api(observer, '/workflows');
    assert.deepEqual(initial.data, []);
    assert.deepEqual((await api(observer, '/credentials')).data, []);
    assert.ok((await installedAPI(observer)).operations.includes('getWorkflows'));
    console.log('Clean Compose volume: zero workflows and zero workflow credentials.');

    const runtime = await isolatedN8n(author);
    const nativeDraft = await withMCP(observer, async rpc => {
      const tools = await mcpTools(rpc);
      const create = tools.has('create_workflow') ? 'create_workflow' : 'create_workflow_from_code';
      const code = `
        import { workflow, trigger } from '@n8n/workflow-sdk';
        const start = trigger({ type: 'n8n-nodes-base.manualTrigger', version: 1, config: { name: 'Start' } });
        export default workflow('engine-check', 'Engine MCP draft').add(start);
      `;
      const validation = await mcpTool(rpc, 'validate_workflow', { code });
      assert.equal(validation.valid, true, 'n8n validates the credential-free SDK fixture');
      return mcpTool(rpc, create, { code });
    });
    assert.ok(nativeDraft.workflowId, 'n8n creates the SDK fixture');
    const mcpDraft = await api(observer, `/workflows/${encodeURIComponent(nativeDraft.workflowId)}`);
    assert.equal(mcpDraft.name, 'Engine MCP draft');
    assert.equal(mcpDraft.active, false);
    await runtime.remove(nativeDraft.workflowId);

    const publication = await publishThroughHub(env, observer, original.Id);
    const { workflowId: id } = publication;
    const saved = await runtime.get(id);
    assert.equal(saved.active, true);
    assert.equal(saved.versionId, publication.nativeVersionId);
    await editor('mcp/workflows/toggle-access', 'PATCH', { workflowIds: [id], availableInMCP: true });
    const reconcile = async () => {
      const { data } = await api(observer, '/workflows');
      assert.deepEqual(data.map(workflow => workflow.id), [id]);
      const readback = await api(observer, `/workflows/${encodeURIComponent(id)}`);
      assert.equal(readback.name, saved.name);
      assert.equal(readback.versionId, saved.versionId);
      assert.equal(readback.activeVersionId, saved.versionId);
      assert.equal(readback.active, true);
      assert.deepEqual((await api(observer, `/executions?workflowId=${encodeURIComponent(id)}`)).data, []);
      await withMCP(observer, async rpc => {
        const tools = await mcpTools(rpc);
        for (const tool of ['search_workflows', 'validate_workflow', 'update_workflow', 'execute_workflow', 'get_workflow_details']) {
          assert.ok(tools.has(tool), `n8n MCP must advertise ${tool}`);
        }
        assert.ok(tools.has('create_workflow') || tools.has('create_workflow_from_code'), 'n8n MCP must advertise a workflow creation tool');
        const details = await mcpTool(rpc, 'get_workflow_details', { workflowId: id });
        assert.equal(details.workflow.id, id);
        assert.equal(details.workflow.versionId, saved.versionId);
        assert.equal(details.workflow.active, true);
      });
      const current = await isolatedN8n(author);
      assert.equal((await current.get(id)).versionId, saved.versionId);
    };
    await reconcile();
    await assert.rejects(api(observer, '/workflows', { method: 'POST', body: {} }), { code: 'N8N_AUTH' });
    compose('restart', 'n8n');
    start();
    assert.equal(inspect().Id, original.Id);
    await reconcile();
    compose('down', '--timeout', '10');
    assert.equal(docker('volume', 'inspect', '--format', '{{.Name}}', volume), volume);
    start();
    assert.notEqual(inspect().Id, original.Id);
    assert.equal(keyFingerprint(), originalKey);
    await reconcile();
    assert.deepEqual((await api(observer, '/credentials')).data, []);
    console.log('Native MCP validated and created an unpublished SDK draft. Author writes, observer read-only access, MCP workflow read, published version, and encryption key survived restart and container recreation.');
    if (process.argv.includes('--worker')) await probeWorkers();
    if (process.argv.includes('--opencode')) await probeOpenCode(base, mcpToken);
  } finally {
    compose('down', '--volumes', '--timeout', '10');
  }
}

await main();
