import { fail, fingerprint, run, workflowBody } from './support.mjs';

const engineProject = 'automation-hub-engine-local';
const engineContainer = `${engineProject}-n8n-1`;
const engineVolume = `${engineProject}_data`;
const dockerInspect = async (kind, name) => {
  const [result] = JSON.parse(await run('docker', ['inspect', `--type=${kind}`, name], { timeout: 10_000 }));
  return result;
};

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

async function deploymentIdentity(inspection, target) {
  const labels = inspection.Config.Labels ?? {};
  if (target === 'fixture') {
    return labels['com.automation-hub.author.isolated'] === 'true' ? inspection.Id : null;
  }
  const [mount] = inspection.Mounts;
  if (labels['com.docker.compose.project'] !== engineProject || labels['com.docker.compose.service'] !== 'n8n' ||
    inspection.Mounts.length !== 1 || mount.Type !== 'volume' || mount.Name !== engineVolume ||
    mount.Destination !== '/home/node/.n8n' || !mount.RW) return null;
  const volume = await dockerInspect('volume', engineVolume);
  if (volume.Name !== engineVolume || volume.Driver !== 'local' || !volume.CreatedAt ||
    volume.Labels?.['com.docker.compose.project'] !== engineProject ||
    volume.Labels?.['com.docker.compose.volume'] !== 'data' || Object.keys(volume.Options ?? {}).length) return null;
  return fingerprint({ project: engineProject, volume: engineVolume, createdAt: volume.CreatedAt });
}

export async function isolatedN8n(config) {
  if (!config) fail(503, 'authoring_unconfigured', 'Configure the dedicated loopback n8n publication engine and a separate Author key.');
  let instance, identity;
  try {
    const context = process.env.DOCKER_CONTEXT;
    const socket = (!context && process.env.DOCKER_HOST) || (await run('docker',
      ['context', 'inspect', ...(context ? [context] : []), '--format', '{{.Endpoints.docker.Host}}'],
      { timeout: 10_000 })).trim();
    if (!socket.startsWith('unix://')) throw new Error('Authoring requires a local Docker socket.');
    const inspection = await dockerInspect('container', config.container);
    const ports = inspection.NetworkSettings.Ports;
    const binds = Object.values(ports).flatMap(port => port ?? []);
    const n8nPort = ports['5678/tcp'];
    if (inspection.State.Running && inspection.Name === `/${config.container}` &&
      binds.length === 1 && n8nPort?.length === 1 &&
      n8nPort[0].HostIp === '127.0.0.1' && n8nPort[0].HostPort === config.port &&
      inspection.Config.Image.startsWith('docker.n8n.io/n8nio/n8n:')) {
      identity = await deploymentIdentity(inspection, config.target);
      instance = inspection.Id;
    }
  } catch { /* Fail closed when Docker cannot attest to the endpoint. */ }
  if (!instance || !identity) {
    fail(503, 'authoring_unavailable', 'The dedicated n8n publication engine could not be verified for this loopback address and data binding.');
  }

  async function api(method, path, body) {
    let response;
    try {
      response = await fetch(`${config.origin}/api/v1/${path}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { 'X-N8N-API-KEY': config.key, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.ok) return await response.json();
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
  const get = id => api('GET', workflowPath(id));
  const getOrNull = async id => {
    try { return await get(id); } catch (error) {
      if (error.code === 'native_not_found') return null;
      throw error;
    }
  };
  const remove = id => api('DELETE', workflowPath(id));
  const executions = async id => {
    const query = new URLSearchParams({ workflowId: id, limit: '20', includeData: 'false' });
    const response = await api('GET', `executions?${query}`);
    return response.data.map(({ id, status, startedAt, stoppedAt }) => ({ id, status, startedAt, stoppedAt }));
  };

  async function assertDefinition(id, expected) {
    const saved = await get(id);
    if (fingerprint(workflowBody(saved)) !== fingerprint(expected)) {
      fail(409, 'native_conflict', 'n8n readback differs from the reviewed workflow definition.');
    }
    return saved;
  }

  return {
    instance, identity, get, getOrNull, remove, executions, assertDefinition,
    create: workflow => api('POST', 'workflows', workflow),
    publish: (id, versionId) => api('POST', `${workflowPath(id)}/publish`, { versionId }),
    unpublish: id => api('POST', `${workflowPath(id)}/unpublish`, {}),
    execution: id => api('GET', `executions/${encodeURIComponent(id)}?includeData=true`),
  };
}
