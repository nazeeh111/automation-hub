import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { api } from '../n8n/client.mjs';
import { n8nRepository, releaseImage, scheduleReleases } from '../n8n/release.mjs';
import { readScopes } from './scopes.mjs';

export const managedProject = 'automation-hub-engine-local';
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
  const restoredVolume = env.HUB_RECOVERED_VOLUME;
  if (restoredVolume !== undefined && !/^[0-9a-f]{64}$/.test(restoredVolume)) return null;
  const volumeName = restoredVolume ?? `${project}_data`;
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
    const bound = restoredVolume ? volume.Labels?.['io.automationhub.restored'] === 'n8n-home' :
      volume.Labels?.['com.docker.compose.project'] === project &&
      volume.Labels?.['com.docker.compose.volume'] === 'data';
    if (!bound || volume.Name !== volumeName || volume.Driver !== 'local' || volume.Scope !== 'local' ||
        !volume.CreatedAt || !volume.Mountpoint || mount.Source !== volume.Mountpoint ||
        Object.keys(volume.Options ?? {}).length) return null;
    const release = scheduleReleases.find(candidate => inspection.Config.Image === releaseImage(candidate));
    let scheduleVersion;
    if (release && inspection.Image) {
      const image = await inspect('image', inspection.Image).catch(() => null);
      if (image?.Id === inspection.Image && image.RepoDigests?.includes(`${n8nRepository}@${release.digest}`)) {
        scheduleVersion = release.version;
      }
    }
    return { origin, timezone, scheduleVersion,
      identity: [socket, inspection.Id, volume.CreatedAt, origin, timezone, inspection.Image, scheduleVersion] };
  } catch {
    return null;
  }
}

export async function checkReadKey(origin, key) {
  const config = { baseUrl: origin, apiKey: key };
  try {
    const { data } = await api(config, '/discover');
    const enabled = Array.isArray(data?.scopes) ? new Set(data.scopes) : null;
    if (!enabled) {
      throw problem(422, 'connect_read_scopes', 'n8n did not report the key’s scopes. The Hub could not verify or save this key.');
    }
    const missing = readScopes.filter(scope => !enabled.has(scope));
    const extra = [...enabled].some(scope => !readScopes.includes(scope));
    if (missing.length || extra) {
      const changes = [];
      if (missing.length) changes.push('Enable ' + missing.join(', ') + '.');
      if (extra) changes.push('Clear every scope outside the four listed for the read key.');
      throw problem(422, 'connect_read_scopes', 'n8n accepted this key. ' + changes.join(' ') + ' The Hub has not saved it.');
    }
    // These checks work on an empty installation; discovery checks the detail
    // scopes without creating, activating, or executing anything.
    await Promise.all(['/workflows?limit=1', '/executions?limit=1&includeData=false'].map(async path => {
      const result = await api(config, path);
      if (!Array.isArray(result?.data)) throw new Error('Invalid list response');
    }));
  } catch (error) {
    if (error.code === 'connect_read_scopes') throw error;
    if (error.code === 'N8N_AUTH' || error.code === 'N8N_API_KEY') {
      throw problem(422, 'connect_read_key', 'n8n did not accept the read key. Check that you copied it from this editor and that it has not expired.');
    }
    throw problem(502, 'connect_api_unavailable', 'The managed n8n Public API could not complete verification. Check that the editor is ready, then try again.');
  }
}
