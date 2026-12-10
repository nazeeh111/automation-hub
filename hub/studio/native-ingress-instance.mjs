import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { localDockerSocket, verifiedImage } from '../author/n8n.mjs';

export const origin = 'http://127.0.0.1:5678';
export const formFileLimit = 1024 * 1024;
const statePath = '/home/node/.n8n';
const label = 'com.automation-hub.native-ingress';
const scopes = [
  'workflow:create', 'workflow:read', 'workflow:activate', 'execution:list', 'execution:read',
  'credential:create', 'dataTable:create', 'dataTableRow:read',
];

// Keep fixture keys and submitted bytes off the Docker command line. This
// client runs in the n8n container's loopback namespace, with no host listener.
const client = `
const { readFileSync } = require('node:fs');
const { path, method, headers, json, multipart } = JSON.parse(readFileSync(0, 'utf8'));
const origin = '${origin}';
const url = new URL(path, origin);
if (!path.startsWith('/') || url.origin !== origin || url.href !== origin + path || url.hash) process.exit(2);
let body;
if (json !== undefined) {
  headers['content-type'] = 'application/json';
  body = JSON.stringify(json);
} else if (multipart !== undefined) {
  body = new FormData();
  body.append('fixture', multipart.marker);
  body.append(multipart.field, new Blob([Buffer.from(multipart.bytes, 'base64')], {
    type: 'application/octet-stream',
  }), 'fixture.bin');
}
(async () => {
  const res = await fetch(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(8000) });
  const reader = res.body?.getReader();
  const chunks = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 512 * 1024) throw new Error('response too large');
    chunks.push(value);
  }
  process.stdout.write(JSON.stringify({
    status: res.status, mime: res.headers.get('content-type'), cookie: res.headers.get('set-cookie'),
    bytes: Buffer.concat(chunks).toString('base64'),
  }));
})().catch(() => process.exit(1));`;

export async function until(label, operation, timeout = 25_000, interval = 200) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await operation();
    if (result) return result;
    await delay(interval);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

export async function nativeIngressInstance() {
  const socket = await localDockerSocket();
  const { DOCKER_CONTEXT, DOCKER_HOST, ...env } = process.env;
  const runId = randomUUID();
  const volume = `automation-hub-native-ingress-${runId}`;
  const ownedContainers = new Set();
  let volumeCreated = false;
  let container;
  let editorCookie;
  let key;

  function docker(args, input) {
    return new Promise((resolve, reject) => {
      const child = execFile('docker', ['--host', socket, ...args], {
        env, timeout: 45_000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
      }, (error, stdout) => {
        if (error) reject(new Error(`Disposable Docker ${args[0]} failed (${error.code ?? error.signal}).`));
        else resolve(stdout.trim());
      });
      child.stdin.on('error', () => {}); // The exec callback reports a failed or timed-out child.
      child.stdin.end(input);
    });
  }

  async function request(path, { method = 'GET', headers = {}, json, multipart } = {}) {
    const result = JSON.parse(await docker(['exec', '-i', container, 'node', '-e', client],
      JSON.stringify({ path, method, headers, json, multipart })));
    return { ...result, bytes: Buffer.from(result.bytes, 'base64') };
  }

  async function jsonRequest(path, options = {}, status = 200) {
    const headers = path.startsWith('/rest/')
      ? { 'browser-id': runId, ...(editorCookie ? { cookie: editorCookie } : {}) }
      : { 'X-N8N-API-KEY': key };
    const res = await request(path, { ...options, headers });
    const route = path.split('?')[0];
    assert.equal(res.status, status, `Native ${options.method ?? 'GET'} ${route}`);
    if (path === '/rest/owner/setup') editorCookie = res.cookie?.split(';')[0];
    return JSON.parse(res.bytes.toString('utf8'));
  }

  async function volumeInfo() {
    const [info] = JSON.parse(await docker(['volume', 'inspect', volume]));
    assert.ok(info.Name === volume && info.Driver === 'local' && !info.Options && info.Labels?.[label] === runId,
      'Expected the new disposable local volume');
    return info;
  }

  async function boot(generation) {
    const name = `${volume}-${generation}`;
    const id = await docker([
      'create', '--pull=never', '--name', name, '--label', `${label}=${runId}`, '--network', 'none',
      '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--tmpfs', '/tmp:rw,nosuid,nodev,mode=1777',
      '--tmpfs', '/home/node/.cache:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700',
      '--mount', `type=volume,src=${volume},dst=${statePath}`,
      '-e', `WEBHOOK_URL=${origin}/`, '-e', `N8N_EDITOR_BASE_URL=${origin}`, '-e', 'N8N_LISTEN_ADDRESS=127.0.0.1',
      '-e', 'N8N_HOST=127.0.0.1', '-e', 'N8N_SECURE_COOKIE=false', '-e', 'N8N_DIAGNOSTICS_ENABLED=false',
      '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false', '-e', 'N8N_TEMPLATES_ENABLED=false',
      '-e', 'N8N_DEFAULT_BINARY_DATA_MODE=filesystem', '-e', 'N8N_FORMDATA_FILE_SIZE_MAX=1',
      '-e', 'N8N_USE_WORKFLOW_PUBLICATION_SERVICE=false', '-e', 'N8N_SCHEDULER_ENABLED=false', verifiedImage,
    ]);
    assert.match(id, /^[a-f0-9]{64}$/);
    ownedContainers.add(id);
    const [info] = JSON.parse(await docker(['inspect', '--type=container', id]));
    assert.ok(info.Id === id && info.Name === `/${name}` && info.Config.Image === verifiedImage &&
      info.Config.Labels?.[label] === runId && info.HostConfig.NetworkMode === 'none' &&
      info.HostConfig.ReadonlyRootfs && !info.HostConfig.Privileged &&
      !Object.keys(info.HostConfig.PortBindings ?? {}).length && !info.HostConfig.PublishAllPorts &&
      Object.keys(info.NetworkSettings.Networks).join() === 'none' &&
      info.Mounts.length === 1 && info.Mounts[0].Type === 'volume' &&
      info.Mounts[0].Name === volume && info.Mounts[0].Destination === statePath,
    'Expected the disposable network-disabled container and its only state mount');
    await docker(['start', id]);
    container = id;
    await until('disposable n8n readiness', async () =>
      (await request('/healthz/readiness').catch(() => null))?.status === 200, 90_000, 750);
    return id;
  }

  async function remove(id) {
    await docker(['rm', '-f', id]);
    ownedContainers.delete(id);
  }

  async function close() {
    const removed = await Promise.allSettled([...ownedContainers].map(remove));
    if (removed.some(result => result.status === 'rejected')) throw new Error('Failed to remove a disposable native ingress container.');
    if (volumeCreated) {
      await volumeInfo();
      await docker(['volume', 'rm', volume]);
      volumeCreated = false;
    }
  }

  try {
    assert.equal(await docker(['volume', 'create', '--label', `${label}=${runId}`, volume]), volume);
    const before = await volumeInfo();
    volumeCreated = true;
    const initialInstance = await boot('before');
    await jsonRequest('/rest/owner/setup', { method: 'POST', json: {
      email: 'native-ingress@example.invalid', firstName: 'Fixture', lastName: 'Operator',
      password: `A1!${randomBytes(24).toString('hex')}`,
    } });
    assert.ok(editorCookie, 'Expected a disposable n8n editor session');
    const offered = (await jsonRequest('/rest/api-keys/scopes')).data.map(scope =>
      typeof scope === 'string' ? scope : scope.name);
    assert.ok(scopes.every(scope => offered.includes(scope)), 'Required disposable API scopes are unavailable');
    key = (await jsonRequest('/rest/api-keys', { method: 'POST', json: {
      label: 'Disposable native ingress verification', scopes, expiresAt: Math.floor(Date.now() / 1000) + 3600,
    } })).data.rawApiKey;
    assert.ok(key, 'Expected a disposable scoped API key');
    return {
      initialInstance, request, api: (path, options, status) => jsonRequest(`/api/v1/${path}`, options, status), close,
      async replace() {
        await docker(['stop', '-t', '8', initialInstance]);
        await remove(initialInstance);
        const replacement = await boot('after');
        const after = await volumeInfo();
        assert.ok(replacement !== initialInstance && after.CreatedAt === before.CreatedAt && after.Mountpoint === before.Mountpoint,
          'Expected a new n8n process with the same isolated persistent volume');
        return replacement;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
