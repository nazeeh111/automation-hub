import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { api, mcpTools, withMCP } from '../n8n/client.mjs';

export const managedProject = 'automation-hub-engine-local';

export const readScopes = ['workflow:list', 'workflow:read', 'execution:list', 'execution:read'];
export const publicationScopes = [
  'workflow:create', 'workflow:read', 'workflow:delete', 'workflow:activate', 'workflow:deactivate',
  'execution:list', 'execution:read',
];

export function problem(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

const dockerCommand = promisify(execFile);
async function runDocker(args, env) {
  const { stdout } = await dockerCommand('docker', args, { env, encoding: 'utf8', timeout: 3500, maxBuffer: 512 * 1024 });
  return stdout.trim();
}

export async function attestEngine(project, env, docker = runDocker) {
  const shell = Object.fromEntries(['PATH', 'HOME', 'DOCKER_CONFIG'].filter(name => env[name]).map(name => [name, env[name]]));
  const container = `${project}-n8n-1`;
  const volumeName = `${project}_data`;
  try {
    const context = env.DOCKER_CONTEXT;
    const socket = (!context && env.DOCKER_HOST) || await docker([
      'context', 'inspect', ...(context ? [context] : []), '--format', '{{.Endpoints.docker.Host}}',
    ], shell);
    if (!/^unix:\/\/\/[^\r\n]+$/.test(socket)) return null;
    const inspect = async (type, name) => JSON.parse(await docker([
      '--host', socket, 'inspect', `--type=${type}`, name,
    ], shell))[0];
    const inspection = await inspect('container', container);
    const labels = inspection.Config.Labels;
    const ports = inspection.NetworkSettings.Ports;
    const binds = Object.values(ports).flatMap(binding => binding ?? []);
    const [binding] = ports['5678/tcp'] ?? [];
    const port = Number(binding?.HostPort);
    if (!inspection.State.Running || inspection.State.Health?.Status !== 'healthy' ||
        !inspection.Id || inspection.Name !== `/${container}` ||
        !/^docker\.n8n\.io\/n8nio\/n8n:[\w.-]+@sha256:[a-f0-9]{64}$/.test(inspection.Config.Image) ||
        labels?.['com.docker.compose.project'] !== project || labels?.['com.docker.compose.service'] !== 'n8n' ||
        ['host', 'container'].some(mode => inspection.HostConfig.NetworkMode.split(':')[0] === mode) ||
        binds.length !== 1 || binding?.HostIp !== '127.0.0.1' ||
        !Number.isInteger(port) || port < 1024 || port > 65535 || String(port) !== binding.HostPort) return null;
    const origin = `http://127.0.0.1:${port}`;
    const values = inspection.Config.Env;
    const timezone = values.find(value => value.startsWith('GENERIC_TIMEZONE='))?.split('=')[1];
    if (!values.includes(`N8N_EDITOR_BASE_URL=${origin}`) || !/^[A-Za-z0-9_+/-]{1,80}$/.test(timezone ?? '')) return null;
    const [mount] = inspection.Mounts;
    if (inspection.Mounts.length !== 1 || mount.Type !== 'volume' || mount.Name !== volumeName ||
        mount.Destination !== '/home/node/.n8n' || !mount.RW) return null;
    const volume = await inspect('volume', volumeName);
    if (volume.Name !== volumeName || volume.Driver !== 'local' || volume.Scope !== 'local' ||
        !volume.CreatedAt || !volume.Mountpoint || mount.Source !== volume.Mountpoint ||
        volume.Labels?.['com.docker.compose.project'] !== project ||
        volume.Labels?.['com.docker.compose.volume'] !== 'data' || Object.keys(volume.Options ?? {}).length) return null;
    return { origin, container, timezone, identity: [socket, inspection.Id, volume.CreatedAt, origin, timezone] };
  } catch {
    return null;
  }
}

async function checkKey(origin, key, scopes, role, lists) {
  const config = { baseUrl: origin, apiKey: key };
  try {
    const { data } = await api(config, '/discover');
    const enabled = new Set(data?.scopes);
    if (!Array.isArray(data?.scopes) || enabled.size !== scopes.length || scopes.some(scope => !enabled.has(scope))) {
      throw problem(422, `connect_${role}_scopes`, `The ${role} key must have exactly the scopes listed in this form.`);
    }
    // These checks work on an empty installation; discovery checks the detail
    // and publish scopes without creating, activating, or executing anything.
    await Promise.all(lists.map(async path => {
      const result = await api(config, path);
      if (!Array.isArray(result?.data)) throw new Error('Invalid list response');
    }));
  } catch (error) {
    if (error.code === `connect_${role}_scopes`) throw error;
    if (error.code === 'N8N_AUTH' || error.code === 'N8N_API_KEY') {
      throw problem(422, `connect_${role}_key`, `n8n did not accept the ${role} key. Check that you copied it from this editor and that it has not expired.`);
    }
    throw problem(502, 'connect_api_unavailable', 'The managed n8n Public API could not complete verification. Check that the editor is ready, then try again.');
  }
}

export function checkReadKey(origin, key) {
  return checkKey(origin, key, readScopes, 'read', ['/workflows?limit=1', '/executions?limit=1&includeData=false']);
}

export function checkPublicationKey(origin, key) {
  return checkKey(origin, key, publicationScopes, 'publication', ['/executions?limit=1&includeData=false']);
}

export async function checkMcpToken(origin, mcpToken) {
  try {
    await withMCP({ baseUrl: origin, mcpToken }, mcpTools);
  } catch {
    throw problem(422, 'connect_mcp_token', 'n8n did not accept the MCP token. Check that instance-level MCP is enabled and copy its current token.');
  }
}
