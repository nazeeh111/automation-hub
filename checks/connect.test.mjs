import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attestEngine } from '../hub/connect/engine.mjs';
import { readScopes } from '../hub/connect/scopes.mjs';
import { applyServiceEnvironment } from '../hub/connect/settings.mjs';
import { startHub } from '../hub/service.mjs';
import { createConnectRoute } from '../hub/connect/service.mjs';
import { hasVerifiedScheduleVersion, n8nRelease, n8nRepository, previousN8nRelease, releaseImage } from '../hub/n8n/release.mjs';

const project = 'automation-hub-connect-unit-check';
const readKey = 'test-only-read-key';
const routes = fileURLToPath(new URL('./', import.meta.url));

async function scratch(t) {
  const directory = await mkdtemp(join(routes, '.connect-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function listener(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

function fakeDocker(port) {
  const origin = `http://127.0.0.1:${port}`;
  const socket = 'unix:///private/fixture/docker.sock';
  const volumeName = `${project}_data`;
  const mountpoint = `/fixture/${volumeName}`;
  const config = {
    container: {
      Id: 'disposable-1', Name: `/${project}-n8n-1`, State: { Running: true, Health: { Status: 'healthy' } },
      HostConfig: { NetworkMode: `${project}_default` },
      NetworkSettings: { Ports: { '5678/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }] } },
      Config: {
        Image: `docker.n8n.io/n8nio/n8n:2.50.9@sha256:${'0'.repeat(64)}`,
        Env: [`N8N_EDITOR_BASE_URL=${origin}`, 'GENERIC_TIMEZONE=Etc/UTC'],
        Labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': 'n8n' },
      },
      Mounts: [{ Type: 'volume', Name: volumeName, Source: mountpoint, Destination: '/home/node/.n8n', RW: true }],
    },
    volume: {
      Name: volumeName, Driver: 'local', Scope: 'local', CreatedAt: 'fixture-date', Mountpoint: mountpoint,
      Labels: { 'com.docker.compose.project': project, 'com.docker.compose.volume': 'data' },
    },
  };
  return { config, origin, socket, docker(args, env) {
    assert.ok(!Object.hasOwn(env, 'HUB_N8N_API_KEY'), 'Docker subprocess does not inherit Hub keys');
    if (args[0] === 'context') return socket;
    assert.deepEqual(args.slice(0, 3), ['--host', socket, 'inspect']);
    return JSON.stringify([config[args[3].split('=')[1]]]);
  } };
}

function client(route, directory, role = 'ui') {
  return (which, body) => route({
    path: `/api/connect/${which}`, method: body ? 'POST' : 'GET', body, directory, role, isReservedCredential: () => false,
  });
}

test('rejects unverified targets before any network request or role credential', async t => {
  let hits = 0;
  const port = await listener(t, (_request, response) => { hits += 1; response.end(); });
  const directory = await scratch(t);
  for (const breakBinding of [
    ({ container }) => { container.Config.Labels['com.docker.compose.project'] = 'another-project'; },
    ({ container }) => { container.Config.Labels['com.docker.compose.service'] = 'other-service'; },
    ({ container }) => { container.Mounts[0].Name = 'foreign_data'; },
    ({ container }) => { container.NetworkSettings.Ports['5678/tcp'][0].HostIp = '0.0.0.0'; },
    ({ container }) => { container.Config.Env[0] = 'N8N_EDITOR_BASE_URL=http://localhost:5678'; },
    ({ volume }) => { volume.Labels['com.docker.compose.volume'] = 'foreign'; },
    ({ volume }) => { volume.Options = { device: '/foreign' }; },
  ]) {
    const fixture = fakeDocker(port);
    const connect = client(createConnectRoute({ project, env: {}, docker: fixture.docker }), directory);
    const { revision, editorUrl } = await connect('status');
    assert.equal(editorUrl, fixture.origin);
    breakBinding(fixture.config);
    await assert.rejects(connect('save', { revision, readKey }), { code: 'connect_stale' });
    const unavailable = await connect('status');
    assert.equal(unavailable.state, 'unavailable');
    assert.equal(unavailable.editorUrl, undefined);
    await assert.rejects(connect('save', { revision: unavailable.revision, readKey }), { code: 'connect_engine_unavailable' });
  }
  let inspectedRemote = false;
  const remote = createConnectRoute({ project, env: { DOCKER_HOST: 'tcp://remote.invalid:2375' },
    docker: () => { inspectedRemote = true; } });
  assert.equal((await client(remote, directory)('status')).state, 'unavailable');
  for (const role of [null, 'reporter']) {
    await assert.rejects(client(remote, directory, role)('status'), { code: 'connect_user_only' });
  }
  assert.equal(inspectedRemote, false);
  assert.equal(hits, 0);
});

test('recovering a managed engine requires its specific labeled home volume', async () => {
  const { config, docker } = fakeDocker(5678);
  const name = '2'.repeat(64);
  config.container.Mounts[0].Name = config.volume.Name = name;
  config.volume.Labels = { 'io.automationhub.restored': 'n8n-home' };
  const env = { HUB_RECOVERED_VOLUME: name };
  assert.ok(await attestEngine(project, env, docker));
  assert.equal(await attestEngine(project, {}, docker), null);
  assert.equal(await attestEngine(project, { HUB_RECOVERED_VOLUME: '3'.repeat(64) }, docker), null);
  config.volume.Labels = {};
  assert.equal(await attestEngine(project, env, docker), null);
});

test('does not follow a credential-bearing Public API redirect', async t => {
  let forwarded = false;
  const redirectPort = await listener(t, (_request, response) => { forwarded = true; response.end(); });
  const port = await listener(t, (_request, response) => {
    response.writeHead(307, { Location: `http://127.0.0.1:${redirectPort}/api/v1/discover` }).end();
  });
  const fixture = fakeDocker(port);
  const directory = await scratch(t);
  const connect = client(createConnectRoute({ project, env: {}, docker: fixture.docker }), directory);
  const { revision } = await connect('status');
  await assert.rejects(connect('save', { revision, readKey }), { code: 'connect_api_unavailable' });
  assert.equal(forwarded, false);
  await assert.rejects(readFile(join(directory, 'service.env')), { code: 'ENOENT' });
});

test('preserves operator engines and rejects an unsafe settings path', async t => {
  const directory = await scratch(t);
  const path = join(directory, 'service.env');
  const operator = 'HUB_N8N_URL=https://operator.invalid\n';
  await writeFile(path, operator, { mode: 0o600 });
  const fixture = fakeDocker(5678);
  const connect = client(createConnectRoute({ project, env: {}, docker: fixture.docker }), directory);
  const { state, revision } = await connect('status');
  assert.equal(state, 'configured');
  await assert.rejects(connect('save', { revision, readKey }), { code: 'connect_configured' });
  assert.equal(await readFile(path, 'utf8'), operator);
  const other = await scratch(t);
  await symlink(path, join(other, 'service.env'));
  await assert.rejects(client(createConnectRoute({ project, env: {}, docker: fixture.docker }), other)('status'),
    { code: 'connect_private_settings' });
});

test('saves a first read-only connection without mutating the active process settings', async t => {
  const port = await listener(t, (request, response) => {
    const data = request.url === '/api/v1/discover' ? { scopes: readScopes } : [];
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data }));
  });
  const fixture = fakeDocker(port);
  const directory = await scratch(t);
  const env = {};
  const connect = client(createConnectRoute({ project, env, docker: fixture.docker }), directory);
  const { revision } = await connect('status');
  assert.deepEqual(await connect('save', { revision, readKey }), { state: 'restart_required', restartRequired: true });
  const path = join(directory, 'service.env');
  assert.equal((await stat(path)).mode & 0o7777, 0o600);
  const text = await readFile(path, 'utf8');
  assert.match(text, /HUB_N8N_API_KEY=/);
  assert.doesNotMatch(text, /HUB_AUTHOR_N8N|HUB_N8N_MCP|HUB_N8N_CONTROLS|HUB_N8N_SCHEDULE_VERSION/);
  assert.deepEqual(env, {});
  assert.equal((await connect('status')).state, 'restart_required');
});

test('attests the exact schedule digest and preserves operator schedule settings', async t => {
  const port = await listener(t, (request, response) => {
    const data = request.url === '/api/v1/discover' ? { scopes: readScopes } : [];
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data }));
  });
  const fixture = fakeDocker(port);
  const digest = 'sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573';
  fixture.config.container.Config.Image = `docker.n8n.io/n8nio/n8n:2.50.9@${digest}`;
  fixture.config.container.Image = 'disposable-image-id';
  fixture.config.image = { Id: 'disposable-image-id', RepoDigests: [`docker.n8n.io/n8nio/n8n@${digest}`] };
  const schedule = 'HUB_N8N_SCHEDULE_VERSION';
  for (const [settings, env, expected] of [
    ['', {}, `${schedule}=2.50.9\n`],
    [`${schedule}=operator-set\n`, {}, `${schedule}=operator-set\n`],
    [`${schedule}=\n`, {}, `${schedule}=\n`],
    ['', { [schedule]: 'operator-env' }, undefined],
  ]) {
    const directory = await scratch(t);
    const path = join(directory, 'service.env');
    await writeFile(path, settings, { mode: 0o600 });
    const connect = client(createConnectRoute({ project, env, docker: fixture.docker }), directory);
    const { revision } = await connect('status');
    await connect('save', { revision, readKey });
    const actual = (await readFile(path, 'utf8')).match(/^HUB_N8N_SCHEDULE_VERSION=.*\n/m)?.[0];
    assert.equal(actual, expected);
  }
  const versionFor = async (image, repoDigests) => {
    fixture.config.container.Config.Image = image;
    fixture.config.image.RepoDigests = repoDigests;
    const directory = await scratch(t);
    const connect = client(createConnectRoute({ project, env: {}, docker: fixture.docker }), directory);
    const { revision } = await connect('status');
    await connect('save', { revision, readKey });
    return (await readFile(join(directory, 'service.env'), 'utf8')).match(/^HUB_N8N_SCHEDULE_VERSION=(.*)$/m)?.[1];
  };
  const previousDigest = `${n8nRepository}@${previousN8nRelease.digest}`;
  assert.equal(await versionFor(releaseImage(previousN8nRelease), [previousDigest]), previousN8nRelease.version);
  await assert.rejects(versionFor(`${n8nRepository}:${n8nRelease.version}`, [`${n8nRepository}@${digest}`]),
    { code: 'connect_engine_unavailable' });
  assert.equal(await versionFor(`${n8nRepository}:9.99.9@${digest}`, [`${n8nRepository}@${digest}`]), undefined);
  assert.equal(await versionFor(releaseImage(n8nRelease), [previousDigest]), undefined);
  assert.equal(await versionFor(releaseImage(n8nRelease), []), undefined);
  assert.equal(hasVerifiedScheduleVersion(previousN8nRelease.version), true);
  assert.equal(hasVerifiedScheduleVersion(n8nRelease.version), true);
  assert.equal(hasVerifiedScheduleVersion('unknown'), false);
});

test('first publication setup verifies the managed engine, preserves the read key, and fences stale form writes', async t => {
  const fixture = fakeDocker(5678);
  const digest = 'sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573';
  fixture.config.container.Config.Image = `docker.n8n.io/n8nio/n8n:2.50.9@${digest}`;
  fixture.config.container.Image = 'verified-image';
  fixture.config.image = { Id: 'verified-image', RepoDigests: [`docker.n8n.io/n8nio/n8n@${digest}`] };
  const directory = await scratch(t);
  const path = join(directory, 'service.env');
  const previous = 'HUB_N8N_API_KEY=read-only-fixture\n';
  await writeFile(path, previous, { mode: 0o600 });
  let verified = 0;
  let concurrent = false;
  const route = createConnectRoute({
    project, env: {}, docker: fixture.docker, async verifyPublisher(config) {
      verified++;
      assert.equal(config.key, 'publication-fixture');
      assert.equal(config.origin, fixture.origin);
      if (concurrent) await writeFile(path, previous + 'HUB_N8N_CONTROLS=0\n', { mode: 0o600 });
    },
  });
  const setup = client(route, directory);
  const { state, revision } = await setup('publication');
  assert.equal(state, 'ready');
  const submit = { revision, publicationKey: 'publication-fixture' };
  await assert.rejects(client(route, directory, 'reporter')('publication', submit), { code: 'connect_user_only' });
  await assert.rejects(setup('publication', { revision, publicationKey: 'read-only-fixture' }), { code: 'publication_separate_key' });
  assert.equal(verified, 0);
  concurrent = true;
  await assert.rejects(setup('publication', submit), { code: 'connect_stale' });
  assert.doesNotMatch(await readFile(path, 'utf8'), /publication-fixture/);
  concurrent = false;
  submit.revision = (await setup('publication')).revision;
  const result = await setup('publication', submit);
  assert.deepEqual(result, { state: 'restart_required', restartRequired: true });
  assert.equal(verified, 2);
  assert.equal((await stat(path)).mode & 0o7777, 0o600);
  assert.match(await readFile(path, 'utf8'), /^HUB_N8N_API_KEY=read-only-fixture\nHUB_N8N_CONTROLS=0\nHUB_AUTHOR_N8N_URL=/);
  assert.equal((await setup('publication')).state, 'restart_required');
});

test('native MCP setup attests the observer and uses discovery only before saving or rotating the token', async t => {
  const mcpToken = 'fixture-native-mcp-token';
  const replacement = 'fixture-replacement-mcp-token';
  const calls = [];
  let replaceEngine = false;
  let replaceDuringRead = false;
  let fixture;
  const port = await listener(t, async (request, response) => {
    if (request.url.startsWith('/api/v1/')) {
      assert.equal(request.headers['x-n8n-api-key'], readKey);
      if (replaceDuringRead && request.url.startsWith('/api/v1/executions')) {
        fixture.config.container.Id = 'disposable-changed-after-observer-read';
      }
      const data = request.url === '/api/v1/discover' ? { scopes: readScopes } : [];
      response.setHeader('Content-Type', 'application/json').end(JSON.stringify({ data }));
      return;
    }
    assert.equal(request.url, '/mcp-server/http');
    assert.equal(request.headers['x-n8n-api-key'], undefined);
    if (![mcpToken, replacement].some(value => request.headers.authorization === `Bearer ${value}`)) {
      response.writeHead(401).end(request.headers.authorization);
      return;
    }
    if (request.method === 'DELETE') {
      calls.push('close-session');
      response.writeHead(204).end();
      return;
    }
    const bytes = [];
    for await (const chunk of request) bytes.push(chunk);
    const { id, method } = JSON.parse(Buffer.concat(bytes));
    calls.push(method);
    if (method === 'notifications/initialized') {
      response.writeHead(202).end();
      return;
    }
    assert.ok(['initialize', 'tools/list'].includes(method), 'MCP setup must not call any tools');
    if (replaceEngine && method === 'tools/list') fixture.config.container.Id = 'disposable-changed-engine';
    const result = method === 'initialize' ? { protocolVersion: '2025-11-25' } :
      { tools: [{ name: 'execute_workflow', inputSchema: { redactionSentinel: 'private-schema' } }] };
    response.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'fixture-session' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  fixture = fakeDocker(port);
  const digest = 'sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573';
  fixture.config.container.Config.Image = `docker.n8n.io/n8nio/n8n:2.50.9@${digest}`;
  fixture.config.container.Image = 'disposable-image-id';
  fixture.config.image = { Id: 'disposable-image-id', RepoDigests: [`docker.n8n.io/n8nio/n8n@${digest}`] };
  const directory = await scratch(t);
  const path = join(directory, 'service.env');
  const previous = `HUB_N8N_URL=${fixture.origin}\nHUB_N8N_API_KEY=${readKey}\nHUB_N8N_CONTROLS=0\n`;
  await writeFile(path, previous, { mode: 0o600 });
  const env = { HUB_N8N_URL: fixture.origin, HUB_N8N_API_KEY: readKey, HUB_AUTHOR_N8N_API_KEY: 'publisher-key-for-fixture' };
  const route = createConnectRoute({ project, env, docker: fixture.docker });
  const connect = client(route, directory);
  for (const role of ['reporter', 'runtime', 'provider:codex']) {
    await assert.rejects(client(route, directory, role)('mcp'), { code: 'connect_user_only' });
  }
  const { state, revision } = await connect('mcp');
  assert.equal(state, 'ready');
  for (const secret of [readKey, env.HUB_AUTHOR_N8N_API_KEY]) {
    await assert.rejects(connect('mcp', { revision, mcpToken: secret }), { code: 'connect_mcp_separate_key' });
  }
  await assert.rejects(route({ path: '/api/connect/mcp', method: 'POST', directory, role: 'ui',
    body: { revision, mcpToken: 'fixture-other-hub-token' }, isReservedCredential: () => true }),
  { code: 'connect_mcp_separate_key' });
  await assert.rejects(connect('mcp', { revision, mcpToken, url: 'http://127.0.0.1:1' }), { code: 'connect_fields' });
  const invalid = 'fixture-invalid-mcp-secret';
  await assert.rejects(connect('mcp', { revision, mcpToken: invalid }), error =>
    error.code === 'connect_mcp_verify' && !error.message.includes(invalid));
  assert.equal(await readFile(path, 'utf8'), previous);
  env.HUB_N8N_URL = 'http://127.0.0.1:1';
  const mismatch = await connect('mcp');
  assert.equal(mismatch.state, 'observer_mismatch');
  await assert.rejects(connect('mcp', { revision: mismatch.revision, mcpToken }), { code: 'connect_mcp_unavailable' });
  env.HUB_N8N_URL = fixture.origin;

  replaceDuringRead = true;
  await assert.rejects(connect('mcp', { revision, mcpToken }), { code: 'connect_stale' });
  assert.deepEqual(calls, [], 'Do not send the MCP token after the observer target changed');
  replaceDuringRead = false;
  fixture.config.container.Id = 'disposable-1';
  replaceEngine = true;
  await assert.rejects(connect('mcp', { revision, mcpToken }), { code: 'connect_stale' });
  assert.equal(await readFile(path, 'utf8'), previous);
  assert.deepEqual(calls.splice(0), ['initialize', 'notifications/initialized', 'tools/list', 'close-session']);
  replaceEngine = false;
  // A freshly saved observer key is reverified against the same managed engine.
  // Publication and MCP credentials can be staged before one operator restart.
  delete env.HUB_N8N_API_KEY;
  delete env.HUB_N8N_URL;
  assert.equal((await connect('status')).state, 'restart_required');
  assert.equal((await connect('mcp')).state, 'ready');
  const receipt = await connect('mcp', { revision: (await connect('mcp')).revision, mcpToken });
  assert.deepEqual(receipt, { state: 'restart_required' });
  assert.deepEqual(calls.splice(0), ['initialize', 'notifications/initialized', 'tools/list', 'close-session']);
  assert.equal(await readFile(path, 'utf8'), `${previous}HUB_N8N_MCP_TOKEN=${mcpToken}\n`);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await connect('mcp')).state, 'restart_required');

  env.HUB_N8N_API_KEY = readKey;
  env.HUB_N8N_URL = fixture.origin;
  applyServiceEnvironment(env, { HUB_N8N_MCP_TOKEN: mcpToken });
  const configured = await connect('mcp');
  assert.equal(configured.state, 'configured');
  assert.ok(!JSON.stringify(configured).includes(mcpToken));
  assert.deepEqual(await connect('mcp', { revision: configured.revision, mcpToken: replacement }),
    { state: 'restart_required' });
  assert.equal(await readFile(path, 'utf8'), `${previous}HUB_N8N_MCP_TOKEN=${replacement}\n`);
  assert.deepEqual(calls, ['initialize', 'notifications/initialized', 'tools/list', 'close-session']);
});

test('managed credential replacement is target-specific and exact, never inferred from configured status', async t => {
  const fixture = fakeDocker(5678);
  const { canReplaceKey, connectionState, publicationState } = await import('../hub/connect/settings.mjs');
  const engine = { origin: fixture.origin, scheduleVersion: n8nRelease.version };
  const values = { HUB_N8N_URL: fixture.origin, HUB_N8N_API_KEY: readKey,
    HUB_AUTHOR_N8N_URL: fixture.origin, HUB_AUTHOR_N8N_API_KEY: 'dedicated-publisher',
    HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-engine-local-n8n-1' };
  const saved = { values, text: Object.entries(values).map(([name, value]) => name + '=' + value).join('\r\n') };
  for (const [name, url, state] of [
    ['HUB_N8N_API_KEY', 'HUB_N8N_URL', connectionState],
    ['HUB_AUTHOR_N8N_API_KEY', 'HUB_AUTHOR_N8N_URL', publicationState],
  ]) {
    const allowed = (data = saved, env = values, target = engine) =>
      canReplaceKey(data, applyServiceEnvironment({}, env), target, name);
    assert.equal(canReplaceKey(saved, applyServiceEnvironment({ [name]: values[name] }, values), engine, name), false);
    assert.equal(allowed(), true);
    assert.equal(allowed(saved, values, null), false);
    assert.equal(allowed(saved, values, { origin: fixture.origin }), false);
    assert.equal(allowed(saved, { ...values, [url]: 'https://operator.invalid' }), false);
    assert.equal(allowed({ ...saved, values: { ...values, [url]: 'https://operator.invalid' } }), false);
    assert.equal(allowed({ ...saved, text: saved.text + '\nexport ' + name + '=another-key' }), false);
    assert.equal(allowed({ ...saved, text: saved.text.replace(name + '=', name + ' = ') }), false);
    assert.equal(allowed(saved, { ...values, [name]: 'a-different-key' }), false);
    assert.equal(state(saved, { ...values, [name]: 'a-different-key' }, engine), 'restart_required');
    assert.equal(state(saved, values, engine), 'configured');
  }
  assert.equal(canReplaceKey(saved, applyServiceEnvironment({}, { ...values, HUB_AUTHOR_N8N_CONTAINER: 'another' }), engine, 'HUB_AUTHOR_N8N_API_KEY'), false);
});

test('rotate read and publication keys in place, protect role secrets, fence stale forms and retain unrelated bytes', async t => {
  let reads = 0;
  const port = await listener(t, (req, response) => {
    reads++;
    assert.equal(req.headers['x-n8n-api-key'], 'replacement-observer');
    const data = req.url.endsWith('/discover') ? { scopes: readScopes } : [];
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data }));
  });
  const fixture = fakeDocker(port);
  fixture.config.container.Config.Image = releaseImage(n8nRelease);
  fixture.config.container.Image = 'verified-image';
  fixture.config.image = { Id: 'verified-image', RepoDigests: [n8nRepository + '@' + n8nRelease.digest] };
  const env = applyServiceEnvironment({}, { HUB_N8N_URL: fixture.origin, HUB_N8N_API_KEY: readKey, HUB_AUTHOR_N8N_URL: fixture.origin,
    HUB_AUTHOR_N8N_API_KEY: 'old-studio-key', HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-engine-local-n8n-1' });
  const directory = await scratch(t);
  const path = join(directory, 'service.env');
  const original = '# owner comment\r\n' + Object.entries(env).map(entry => entry.join('=')).join('\r\n') +
    '\r\nHUB_N8N_CONTROLS=0\r\nHUB_N8N_TIMEZONE=Asia/Tokyo';
  await writeFile(path, original, { mode: 0o600 });
  let studioChecks = 0;
  const route = createConnectRoute({ project, env, docker: fixture.docker, async verifyPublisher({ key }) {
    studioChecks++;
    assert.equal(key, 'new-studio-key');
  } });
  const connect = client(route, directory);
  const first = await connect('status');
  const studio = await connect('publication');
  assert.ok(first.canReplace && studio.canReplace);
  assert.notEqual(first.revision, studio.revision);
  const body = { revision: first.revision, readKey: 'replacement-observer' };
  await assert.rejects(connect('save', body), { code: 'connect_configured' });
  for (const [operation, revision, key] of [['save', first.revision, 'readKey'], ['publication', studio.revision, 'publicationKey']]) {
    await assert.rejects(route({ path: '/api/connect/' + operation, method: 'POST', directory, role: 'ui',
      body: { revision, replace: true, [key]: 'fixture-hub-secret' }, isReservedCredential: () => true }),
    { code: 'connect_credentials' });
  }
  assert.equal(reads + studioChecks, 0);
  assert.equal(await readFile(path, 'utf8'), original);
  assert.equal((await connect('save', { ...body, replace: true })).state, 'restart_required');
  assert.equal(reads, 3);
  assert.equal((await connect('status')).state, 'restart_required');
  assert.equal(env.HUB_N8N_API_KEY, readKey);
  const publish = { revision: studio.revision, replace: true, publicationKey: 'new-studio-key' };
  await assert.rejects(connect('publication', publish), { code: 'connect_stale' });
  assert.equal(studioChecks, 0);
  publish.revision = (await connect('publication')).revision;
  assert.equal((await connect('publication', publish)).state, 'restart_required');
  assert.equal(studioChecks, 1);
  assert.equal((await connect('publication')).state, 'restart_required');
  assert.equal(await readFile(path, 'utf8'), original.replace(readKey, body.readKey).replace('old-studio-key', publish.publicationKey));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  env.HUB_N8N_API_KEY = body.readKey;
  env.HUB_AUTHOR_N8N_API_KEY = publish.publicationKey;
  assert.equal((await connect('status')).canReplace, true);
  assert.equal((await connect('publication')).canReplace, true);
});

test('the authenticated dispatcher never sends Hub role or author tokens to n8n, even on replacement', async t => {
  let outbound = 0;
  const port = await listener(t, (req, res) => { outbound++; res.writeHead(500).end(); });
  const fixture = fakeDocker(port);
  fixture.config.container.Config.Image = releaseImage(n8nRelease);
  fixture.config.container.Image = 'verified-image';
  fixture.config.image = { Id: 'verified-image', RepoDigests: [n8nRepository + '@' + n8nRelease.digest] };
  const directory = await scratch(t);
  const providerTokenDirectory = join(directory, 'clients');
  const path = join(directory, 'service.env');
  const values = { HUB_N8N_URL: fixture.origin, HUB_N8N_API_KEY: readKey,
    HUB_AUTHOR_N8N_URL: fixture.origin, HUB_AUTHOR_N8N_API_KEY: 'fixture-publisher',
    HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-engine-local-n8n-1', HUB_N8N_MCP_TOKEN: 'fixture-mcp' };
  const original = Object.entries(values).map(entry => entry.join('=')).join('\n') + '\n';
  await writeFile(path, original, { mode: 0o600 });
  const route = env => createConnectRoute({ project, env, docker: fixture.docker, verifyPublisher: async () => { outbound++; } });
  const managed = route(applyServiceEnvironment({}, values));
  const inherited = client(route(applyServiceEnvironment({ ...values }, values)), directory);
  const hub = await startHub({ directory, port: 0, providerTokenDirectory, modules: {
    connect: { connectRoute: managed }, author: { authorRoute: () => undefined },
  } });
  t.after(() => hub.close());
  const tokens = await Promise.all(['ui', 'reporter', 'runtime'].map(role => readFile(join(directory, role + '.token'), 'utf8')));
  const request = async (operation, body) => {
    const response = await fetch(hub.origin + '/api/connect/' + operation, {
      method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + tokens[0], 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  assert.equal((await request('author-providers', { id: 'fixture-author' })).status, 200);
  tokens.push((await readFile(join(providerTokenDirectory, 'fixture-author.token'), 'utf8')).trim());
  for (const [status, operation, field] of [
    ['status', 'save', 'readKey'], ['publication', 'publication', 'publicationKey'], ['mcp', 'mcp', 'mcpToken'],
  ]) {
    const { data } = await request(status);
    assert.equal(data.canReplace, true);
    const write = (revision, key) => ({ revision, [field]: key, ...(operation !== 'mcp' && { replace: true }) });
    const external = await inherited(status);
    assert.equal(external.canReplace, false);
    await assert.rejects(inherited(operation, write(external.revision, 'fixture-replacement')), { status: 409 });
    await assert.rejects(managed({ path: '/api/connect/' + operation, method: 'POST', directory, role: 'ui',
      body: write(data.revision, tokens[0]) }), { code: 'connect_guard_unavailable' });
    for (const token of tokens) {
      const result = await request(operation, write(data.revision, token));
      assert.equal(result.status, 422);
      assert.equal(result.data.code, operation === 'mcp' ? 'connect_mcp_separate_key' : 'connect_credentials');
      assert.ok(!JSON.stringify(result.data).includes(token));
    }
  }
  assert.equal(outbound, 0);
  assert.equal(await readFile(path, 'utf8'), original);
});
