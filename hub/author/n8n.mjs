import { fail, fingerprint, run, workflowBody } from './support.mjs';
import { setTimeout as pause } from 'node:timers/promises';
import { attestEngine, managedProject } from '../connect/engine.mjs';
import { hasVerifiedScheduleVersion, n8nRelease, releaseImage } from '../n8n/release.mjs';

const engineContainer = `${managedProject}-n8n-1`;
export const verifiedImage = releaseImage(n8nRelease);

// Native activation can outlive the HTTP write. Poll only its readback, never
// the write. A pending receipt is left intact if n8n still hasn't settled.
export async function readPublishedState(read, wait = pause) {
  let current = await read();
  for (const delay of [200, 400, 800, 1600]) {
    if (current?.publicationStatus?.status !== 'in_progress') break;
    await wait(delay);
    current = await read();
  }
  const status = current?.publicationStatus;
  if (!status) return current;
  if (status.status === 'in_progress') {
    fail(409, 'native_publication_pending', 'n8n is still applying the publication. Check the workflow in n8n before reconciling.');
  }
  if (!Object.hasOwn(status, 'liveVersionId') || !(status.liveVersionId === null ||
      (typeof status.liveVersionId === 'string' && status.liveVersionId))) {
    fail(409, 'native_publication_unknown', 'n8n did not identify the live version. Inspect publication in n8n.');
  }
  return { ...current, active: Boolean(status.liveVersionId), activeVersionId: status.liveVersionId };
}

export function authorConfig(env = process.env) {
  let url;
  try { url = new URL(env.HUB_AUTHOR_N8N_URL); } catch { /* Not configured. */ }
  const container = env.HUB_AUTHOR_N8N_CONTAINER;
  const key = env.HUB_AUTHOR_N8N_API_KEY;
  const target = container === engineContainer ? 'production' :
    /^automation-hub-author-[a-z0-9-]{1,60}$/.test(container ?? '') ? 'fixture' : null;
  if (!url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
    url.pathname !== '/' || url.username || url.password || url.search || url.hash ||
    !target || !key || key === env.HUB_N8N_API_KEY || key === env.HUB_N8N_MCP_TOKEN) return null;
  return { origin: url.origin, port: url.port, container, key, target };
}

export async function localDockerSocket(env = process.env) {
  const context = env.DOCKER_CONTEXT;
  const socket = (!context && env.DOCKER_HOST) || (await run('docker',
    ['context', 'inspect', ...(context ? [context] : []), '--format', '{{.Endpoints.docker.Host}}'],
    { timeout: 10_000, env })).trim();
  if (!/^unix:\/\/\/[^\r\n]+$/.test(socket)) throw new Error('Authoring requires a local Docker socket.');
  return socket;
}

async function inspectContainer(socket, container) {
  const { DOCKER_CONTEXT, DOCKER_HOST, ...env } = process.env;
  return JSON.parse(await run('docker', ['--host', socket, 'inspect', '--type=container', container],
    { timeout: 10_000, env }))[0];
}

function synchronousTriggers(inspection) {
  const env = inspection?.Config?.Env ?? [];
  return ['N8N_USE_WORKFLOW_PUBLICATION_SERVICE', 'N8N_SCHEDULER_ENABLED', 'N8N_MULTI_MAIN_SETUP_ENABLED'].every(name =>
    env.filter(value => value.startsWith(`${name}=`)).join() === `${name}=false` &&
    !env.some(value => value.startsWith(`${name}_FILE=`)));
}

async function attestPublication(config) {
  if (config.target === 'production') {
    const manifest = await attestEngine(managedProject, process.env);
    if (!manifest || manifest.origin !== config.origin || !hasVerifiedScheduleVersion(manifest.scheduleVersion)) return null;
    const [socket, instance, volumeCreatedAt] = manifest.identity;
    const inspection = await inspectContainer(socket, config.container).catch(() => null);
    return {
      instance, identity: fingerprint({ project: managedProject, socket, volumeCreatedAt }),
      publicationEvents: workflowId => publicationEvents(socket, instance, workflowId),
      idempotencyVerified: true, cutoverReady: inspection?.Id === instance && synchronousTriggers(inspection),
    };
  }
  const socket = await localDockerSocket();
  const inspection = await inspectContainer(socket, config.container);
  const ports = inspection.NetworkSettings.Ports;
  const binds = Object.values(ports).flatMap(port => port ?? []);
  const [binding] = ports['5678/tcp'] ?? [];
  if (!inspection.State.Running || inspection.Name !== `/${config.container}` ||
    inspection.Config.Labels?.['com.automation-hub.author.isolated'] !== 'true' ||
    binds.length !== 1 || binding?.HostIp !== '127.0.0.1' || binding.HostPort !== config.port ||
    inspection.Config.Image !== verifiedImage) return null;
  return { instance: inspection.Id, identity: inspection.Id, idempotencyVerified: true,
    publicationEvents: workflowId => publicationEvents(socket, inspection.Id, workflowId),
    cutoverReady: synchronousTriggers(inspection) };
}

// An inactive workflow has no publication history in the native HTTP API.
// Read just the newest two lifecycle events inside the verified engine. No
// editor session, provider credential, workflow body or user ID crosses here.
export function publicationQuery(workflowId) {
  const db = new (require('node:sqlite').DatabaseSync)('/home/node/.n8n/database.sqlite', { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON');
    return db.prepare('SELECT id,event,versionId,createdAt FROM workflow_publish_history WHERE workflowId=? ORDER BY id DESC LIMIT 2')
      .all(workflowId);
  } finally { db.close(); }
}

async function publicationEvents(socket, instance, workflowId) {
  if (!/^[a-f0-9]{64}$/.test(instance) || !/^[A-Za-z0-9_-]{1,36}$/.test(workflowId)) return [];
  const query = `console.log(JSON.stringify((${publicationQuery})(process.argv[1])))`;
  const env = Object.fromEntries(['HOME','PATH','DOCKER_CONFIG'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
  const output = await run('docker', ['--host', socket, 'exec', '--user', '1000:1000', instance,
    'node', '--no-warnings', '--input-type=commonjs', '-e', query, '--', workflowId], { env, timeout: 5000, maxBuffer: 4096 });
  return JSON.parse(output);
}

export async function isolatedN8n(config) {
  if (!config) fail(503, 'authoring_unconfigured', 'Configure the dedicated loopback n8n publication engine and a separate Author key.');
  const attestation = await attestPublication(config).catch(() => null);
  if (!attestation?.instance || !attestation.identity) {
    fail(503, 'authoring_unavailable', 'The dedicated n8n publication engine could not be verified for this loopback address and data binding.');
  }

  return nativeClient(config, attestation);
}

// Called only after the dedicated publication engine and data binding are attested.
export async function nativeClient(config, attestation) {
  async function api(method, path, body, idempotencyKey) {
    let response;
    try {
      response = await fetch(`${config.origin}/api/v1/${path}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { 'X-N8N-API-KEY': config.key, 'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.ok) return response.status === 204 ? null : await response.json();
    } catch {
      fail(503, 'authoring_unavailable', 'The n8n publication API did not return a valid response.');
    }
    const detail = `${method} /api/v1/${path.split('?')[0]} returned HTTP ${response.status}.`;
    if (response.status === 404) fail(404, 'native_not_found', `n8n resource was not found. ${detail}`);
    if (response.status === 401 || response.status === 403) fail(503, 'native_authorization', `Check the n8n publication API key and scopes. ${detail}`);
    if (response.status === 409) fail(409, 'native_write_conflict', `The n8n publication engine reported a conflict. ${detail}`);
    fail(502, 'native_operation_failed', `The n8n publication engine rejected an operation. ${detail}`);
  }

  const workflowPath = id => `workflows/${encodeURIComponent(id)}`;
  const get = id => readPublishedState(async () => {
    const record = await api('GET', workflowPath(id));
    if (record?.id !== id) fail(409, 'native_conflict', 'n8n returned a different workflow. Check the publication target.');
    return record;
  });
  const getOrNull = async id => {
    try { return await get(id); } catch (error) {
      if (error.code === 'native_not_found') return null;
      throw error;
    }
  };
  const executions = async id => {
    const query = new URLSearchParams({ workflowId: id, limit: '20', includeData: 'false' });
    const response = await api('GET', `executions?${query}`);
    return response.data.map(({ id, status, startedAt, stoppedAt }) => ({ id, status, startedAt, stoppedAt }));
  };

  const { data } = await api('GET', 'discover');
  const required = ['workflow:create', 'workflow:read', 'workflow:activate', 'workflow:deactivate',
    'execution:list', 'execution:read'];
  if (!Array.isArray(data?.scopes) || !required.every(scope => data.scopes.includes(scope))) {
    fail(503, 'native_authorization', 'Use a separate Author key with workflow create, read, activate and deactivate, and execution list and read scopes.');
  }
  const operations = new Set(Object.values(data.resources ?? {}).flatMap(resource =>
    (resource.endpoints ?? []).map(endpoint => endpoint.operationId)));
  if (!['createWorkflow', 'getWorkflow', 'publishWorkflow', 'unpublishWorkflow', 'getExecutions', 'getExecution']
    .every(operation => operations.has(operation))) {
    fail(503, 'native_authoring_api', 'The publication engine did not advertise the required Author operations.');
  }
  const studioScopes = new Set([...required, 'credential:read']);
  const additionalScopeCount = [...new Set(data.scopes)].filter(scope => !studioScopes.has(scope)).length;
  const credentialBindingReady = data.scopes.includes('credential:read') && operations.has('getCredential');

  async function credentialMetadata(id) {
    if (!credentialBindingReady) {
      fail(503, 'credential_read_unavailable', 'Credential binding needs n8n credential metadata read access on the Author API key.');
    }
    try {
      const { id: credentialId, name, type, isResolvable, updatedAt } = await api('GET', `credentials/${encodeURIComponent(id)}`);
      return { id: credentialId, name, type, isResolvable, updatedAt };
    } catch (error) {
      // Do not include credential IDs, names, or error bodies in Studio errors.
      if (error.code === 'native_not_found' || error.code === 'native_authorization') return null;
      fail(503, 'credential_read_unavailable', 'n8n did not return credential metadata for verification.');
    }
  }

  async function assertDefinition(id, expected) {
    const saved = await get(id);
    if (fingerprint(workflowBody(saved)) !== fingerprint(expected)) {
      fail(409, 'native_conflict', 'n8n readback differs from the reviewed workflow definition.');
    }
    return saved;
  }

  return {
    ...attestation, credentialFingerprint: fingerprint(config.key), credentialBindingReady, credentialMetadata, additionalScopeCount,
    get, getOrNull, executions, assertDefinition,
    stop: data.scopes.includes('execution:stop') && operations.has('stopExecution')
      ? id => api('POST', `executions/${encodeURIComponent(id)}/stop`, {}) : null,
    create: (workflow, key) => api('POST', 'workflows', workflow, key),
    publish: (id, versionId, key) => api('POST', `${workflowPath(id)}/publish`, { versionId }, key),
    unpublish: (id, key) => api('POST', `${workflowPath(id)}/unpublish`, {}, key),
    executionSummary: id => api('GET', `executions/${encodeURIComponent(id)}?includeData=false`),
    execution: id => api('GET', `executions/${encodeURIComponent(id)}?includeData=true`),
  };
}
