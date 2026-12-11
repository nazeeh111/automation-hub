import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const inspectDocker = promisify(execFile);
const gatewayName = 'automation-hub-engine-local-gateway-1';
const dnsHostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
// Keep unrelated container settings out of the Docker subprocess output.
const gatewayFormat = [
  '{{if and .State.Running (eq (index .Config.Labels "com.docker.compose.project") "automation-hub-engine-local") (eq (index .Config.Labels "com.docker.compose.service") "gateway")}}',
  '{{range .Config.Env}}{{$name := index (split . "=") 0}}{{if or (eq $name "HUB_PUBLIC_MCP") (eq $name "HUB_PUBLIC_HOST")}}{{println (json .)}}{{end}}{{end}}{{end}}',
].join('');

export async function discoverGatewayMcp(inspect = inspectDocker) {
  try {
    const { stdout } = await inspect('docker', ['--host', 'unix:///var/run/docker.sock',
      'inspect', '--type=container', '--format', gatewayFormat, gatewayName], { timeout: 2500, maxBuffer: 4096 });
    const values = stdout.trim().split('\n').map(line => JSON.parse(line));
    if (values.length !== 2 || !values.includes('HUB_PUBLIC_MCP=1')) return null;
    const host = values.find(value => value.startsWith('HUB_PUBLIC_HOST='))?.slice('HUB_PUBLIC_HOST='.length);
    if (!host || host.length > 253 || !dnsHostname.test(host)) return null;
    return 'https://' + host.toLowerCase() + '/mcp-server/http';
  } catch {
    return null;
  }
}

const pathName = '/api/deployment';
const currencies = new Set(Intl.supportedValuesOf('currency'));

function monthlyEstimate(amount, currency) {
  if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(amount ?? '') || !currencies.has(currency)) return null;
  return { amount, currency };
}

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

export function createDeploymentRoute({ workerOrigin, amount, currency, managedSetup = false, discoverMcp = discoverGatewayMcp } = {}) {
  const estimate = workerOrigin ? monthlyEstimate(amount, currency) : null;
  return async ({ path, method, role, workerRecovery }) => {
    if (path !== pathName) return undefined;
    if (role !== 'ui') throw problem(403, 'Deployment diagnostics require a private Hub session.');
    if (method !== 'GET') throw problem(405, 'Method not allowed.');
    if (!workerOrigin) return { deployment: 'local' };

    const origin = workerOrigin();
    return {
      deployment: 'remote',
      ...(managedSetup && { managedSetup: true, hostedMcpUrl: await discoverMcp() }),
      runtime: { listener: origin ? 'listening' : 'unavailable', origin, workerRecovery: workerRecovery === 'ready' ? 'ready' : 'unavailable' },
      observedAt: new Date().toISOString(),
      monthlyEstimate: estimate,
    };
  };
}

export const localDeploymentRoute = createDeploymentRoute();
