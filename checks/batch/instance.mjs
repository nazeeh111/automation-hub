import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const image = 'docker.n8n.io/n8nio/n8n:2.50.9@sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573';
const hubEntry = fileURLToPath(new URL('../../hub/service.mjs', import.meta.url));

export async function eventually(label, operation, timeout = 30_000, interval = 150) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const result = await operation();
    if (result) return result;
    await delay(interval);
  }
  throw new Error(`Timed out: ${label}`);
}

async function request(origin, path, { method = 'GET', headers = {}, body, status = 200 } = {}) {
  const safePath = path.split('?')[0];
  const response = await fetch(origin + path, {
    method, headers: {
      accept: 'application/json', ...headers,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(10_000),
  }).catch(error => {
    throw new Error(`${method} ${safePath}: ${error.cause?.code ?? error.name}`);
  });
  const data = response.status === 204 ? null : await response.json();
  const unregistered = response.status === 404 &&
    typeof data?.message === 'string' && data.message.includes('not registered');
  const routeReason = unregistered ? ' (n8n reports that the webhook is not registered)' : '';
  if (response.status !== status) {
    const error = new Error(`${method} ${safePath} returned ${response.status}; expected ${status}${routeReason}`);
    error.unregistered = unregistered;
    throw error;
  }
  return { response, data };
}

// Docker Desktop routes a container to the Mac's loopback over
// host.docker.internal. Native Linux Docker needs its own loopback ports.
async function linuxPorts() {
  const sockets = [createServer(), createServer()];
  try {
    await Promise.all(sockets.map(socket => once(socket.listen(0, '127.0.0.1'), 'listening')));
    return sockets.map(socket => socket.address().port);
  } finally {
    await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
  }
}

export async function startInstance() {
  let codex = process.env.HUB_WORKER_CODEX_EXECUTABLE;
  if (codex) {
    assert.ok(isAbsolute(codex) && existsSync(codex), 'Use an absolute path to a trusted Codex executable');
  } else {
    codex = (process.env.PATH ?? '').split(':').filter(isAbsolute)
      .map(folder => join(folder, 'codex')).find(existsSync);
  }
  const directory = await mkdtemp(join(process.env.BATCH_PROOF_TMP ?? tmpdir(), 'hub-batch-proof-'));
  const name = `hub-batch-proof-${randomUUID().slice(0, 12)}`;
  const docker = async (...args) => {
    try {
      return (await exec('docker', args, { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 })).stdout.trim();
    } catch (error) {
      throw new Error(`Isolated Docker ${args[0]} failed (${error.code ?? error.signal})`);
    }
  };
  let hub;
  let hubExit;
  let hubOrigin;
  let n8nOrigin;
  let launched = false;
  let uiToken;
  let runtimeToken;
  let editorCookie;
  let apiKey;
  function worker(path, { role = 'ui', ...options } = {}) {
    const bearer = { ui: uiToken, runtime: runtimeToken }[role];
    return request(hubOrigin, `/api/workers${path}`, {
      ...options, headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    }).then(result => result.data);
  }
  async function startHub() {
    const env = Object.fromEntries(['PATH', 'HOME', 'LANG', 'TMPDIR', 'PLAYWRIGHT_BROWSERS_PATH']
      .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    Object.assign(env, {
      HUB_WORKER_FIXTURES: '1',
      HUB_DATA_DIR: directory,
      HUB_PORT: hubOrigin ? new URL(hubOrigin).port : '0',
      HUB_N8N_URL: n8nOrigin,
      HUB_N8N_API_KEY: apiKey,
      HUB_N8N_INSTANCE_ID: name,
    });
    // The restart deliberately makes one still-queued CLI item fail closed.
    // The first CLI item already reached the real local Responses fixture.
    env.HUB_WORKER_CODEX_EXECUTABLE = hubOrigin ? '/usr/bin/false' : (codex ?? '/usr/bin/false');
    hub = spawn(process.execPath, [hubEntry], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    hubExit = new Promise((resolve, reject) => {
      hub.once('error', reject);
      hub.once('exit', (code, signal) => resolve({ code, signal }));
    });
    hubOrigin = await Promise.race([
      new Promise(resolve => {
        let output = '';
        hub.stdout.on('data', chunk => {
          output += chunk;
          const announcement = output.match(/Automation Hub listening at (http:\/\/127\.0\.0\.1:\d+)/);
          if (announcement) resolve(announcement[1]);
        });
      }),
      hubExit.then(({ code }) => { throw new Error(`Hub service exited before readiness (${code})`); }),
      delay(15_000, null, { ref: false }).then(() => { throw new Error('Hub did not announce readiness'); }),
    ]);
    const nextTokens = await Promise.all(['ui', 'runtime'].map(async role =>
      (await readFile(join(directory, `${role}.token`), 'utf8')).trim()));
    assert.ok(nextTokens.every(token => /^[a-f0-9]{64}$/.test(token)) && nextTokens[0] !== nextTokens[1],
      'Hub minted two valid, distinct role credentials');
    if (uiToken) assert.ok(nextTokens[0] === uiToken && nextTokens[1] === runtimeToken,
      'Hub restart retained both role credentials');
    [uiToken, runtimeToken] = nextTokens;
    return hub.pid;
  }
  async function stopHub(signal) {
    hub.kill(signal);
    const status = await hubExit;
    hub = null;
    return status;
  }
  async function n8n(path, options = {}) {
    const headers = path.startsWith('/rest/')
      ? { 'browser-id': 'disposable-hub-batch', ...(editorCookie ? { cookie: editorCookie } : {}) }
      : path.startsWith('/api/v1/') ? { 'X-N8N-API-KEY': apiKey } : {};
    const { response, data } = await request(n8nOrigin, path, { ...options, headers });
    if (!editorCookie) editorCookie = response.headers.get('set-cookie')?.split(';')[0];
    return data;
  }
  async function stop() {
    try {
      if (launched) await docker('rm', '-f', name);
    } finally {
      if (hub) await stopHub('SIGKILL');
      await rm(directory, { recursive: true, force: true });
    }
  }
  try {
    const context = await docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}');
    assert.ok(context.startsWith('unix://') && (!process.env.DOCKER_HOST || process.env.DOCKER_HOST.startsWith('unix://')),
      'Use a local Docker Unix socket for the batch rehearsal');
    const [port, broker] = process.platform === 'linux' ? await linuxPorts() : [];
    const network = port
      ? ['--network=host', '-e', 'N8N_LISTEN_ADDRESS=127.0.0.1', '-e', 'N8N_PORT=' + port,
        '-e', 'N8N_RUNNERS_BROKER_LISTEN_ADDRESS=127.0.0.1', '-e', 'N8N_RUNNERS_BROKER_PORT=' + broker]
      : ['-p', '127.0.0.1::5678'];
    await docker('run', '--detach', '--rm', '--pull=never', '--name', name, ...network,
      '--tmpfs', '/home/node/.n8n:uid=1000,gid=1000,mode=0700',
      '-e', 'N8N_SECURE_COOKIE=false', '-e', 'N8N_DIAGNOSTICS_ENABLED=false',
      '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false', '-e', 'N8N_TEMPLATES_ENABLED=false', image);
    launched = true;
    n8nOrigin = port ? 'http://127.0.0.1:' + port : `http://${await docker('port', name, '5678/tcp')}`;
    await eventually('disposable n8n readiness', async () => {
      const response = await fetch(`${n8nOrigin}/healthz/readiness`, { signal: AbortSignal.timeout(2_000) }).catch(() => null);
      return response?.ok;
    }, 90_000, 500);
    const actualVersion = await docker('exec', name, 'n8n', '--version');
    assert.equal(actualVersion, '2.50.9', 'The isolated n8n executable must match the pinned image');
    await n8n('/rest/owner/setup', { method: 'POST', body: {
      email: 'mixed-batch@example.invalid', firstName: 'Fixture', lastName: 'Operator',
      password: `A1!${randomBytes(24).toString('hex')}`,
    } });
    assert.ok(editorCookie, 'A disposable n8n session was issued');
    const scopes = [
      'workflow:create', 'workflow:activate', 'workflow:list', 'workflow:read',
      'execution:list', 'execution:read', 'credential:create',
    ];
    const available = (await n8n('/rest/api-keys/scopes')).data.map(scope => typeof scope === 'string' ? scope : scope.name);
    assert.ok(scopes.every(scope => available.includes(scope)), 'The disposable instance exposes the required API scopes');
    apiKey = (await n8n('/rest/api-keys', { method: 'POST', body: {
      label: 'Disposable batch proof', scopes, expiresAt: Math.floor(Date.now() / 1000) + 3600,
    } })).data.rawApiKey;
    assert.ok(apiKey, 'n8n minted a disposable scoped key');
    let hubPid = await startHub();
    const catalog = await worker('/catalog', { role: 'runtime' });
    assert.equal(catalog.mode, 'fixture');
    assert.equal(catalog.workers.find(item => item.id === 'browser.review')?.setup, 'ready',
      'Install the repository Chromium with npm run browser:install');
    return {
      hubOrigin, worker, n8n, stop, codex: Boolean(codex),
      dockerHubOrigin: port ? hubOrigin : `http://host.docker.internal:${new URL(hubOrigin).port}`,
      async restartHub() {
        const previous = hubOrigin;
        assert.equal((await stopHub('SIGKILL')).signal, 'SIGKILL');
        const pid = await startHub();
        assert.equal(hubOrigin, previous);
        assert.notEqual(pid, hubPid);
        hubPid = pid;
      },
      async createRuntimeCredential(name) {
        const result = await n8n('/api/v1/credentials', { method: 'POST', status: 200, body: {
          name, type: 'httpHeaderAuth', data: { name: 'Authorization', value: `Bearer ${runtimeToken}` },
        } });
        return result.id;
      },
      async openOperator(page) {
        await page.addInitScript(token => sessionStorage.setItem('automation-hub-session', token), uiToken);
        await page.goto(hubOrigin);
        await page.getByRole('complementary', {name:'Automation index',exact:true}).waitFor();
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
