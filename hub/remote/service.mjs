import { createHash, timingSafeEqual, X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:https';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDeploymentRoute } from '../connect/deployment.mjs';
import * as n8n from '../n8n/service.mjs';
import { startHub } from '../service.mjs';
import * as workers from '../workers/service.mjs';

const prefix = '/api/workers/';
const healthPath = `${prefix}health`;
const dnsName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const hash = value => createHash('sha256').update(value).digest();
const auth = async (directory, role) => `Bearer ${(await readFile(join(directory, `${role}.token`), 'utf8')).trim()}`;

async function privateKey(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 64 * 1024) {
      throw new Error('The remote TLS key must be an owner-private regular file.');
    }
    return await file.readFile();
  } finally {
    await file.close();
  }
}

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function forward(request, response, origin, target, authorization) {
  const headers = { authorization };
  for (const key of ['content-type', 'content-length']) {
    if (request.headers[key] !== undefined) headers[key] = request.headers[key];
  }
  const upstream = httpRequest(origin, { path: target.pathname + target.search, method: request.method, headers }, reply => {
    const headers = { 'content-type': 'application/json' };
    if (reply.headers['retry-after'] !== undefined) headers['retry-after'] = reply.headers['retry-after'];
    response.writeHead(reply.statusCode, headers);
    reply.on('error', error => response.destroy(error));
    reply.pipe(response);
  });
  upstream.setTimeout(25_000, () => upstream.destroy());
  upstream.on('error', () => {
    if (response.destroyed) return;
    if (response.headersSent) response.destroy();
    else json(response, 502, { error: 'The worker response was not confirmed.' });
  });
  response.on('close', () => upstream.destroy());
  request.pipe(upstream);
}

export async function startRemoteWorkerHost({
  directory = process.env.HUB_DATA_DIR,
  hubPort = Number(process.env.HUB_PORT ?? 4321),
  hostname = process.env.HUB_REMOTE_HOST,
  bind = process.env.HUB_REMOTE_BIND || '127.0.0.1',
  port = Number(process.env.HUB_REMOTE_PORT ?? 8443),
  certFile = process.env.HUB_REMOTE_CERT_FILE,
  keyFile = process.env.HUB_REMOTE_KEY_FILE,
  rehearsal = false,
  authoring = process.env.HUB_REMOTE_AUTHORING === '1',
} = {}) {
  if (![directory, certFile, keyFile].every(path => typeof path === 'string' && isAbsolute(path))
      || typeof hostname !== 'string' || hostname.length > 253 || !dnsName.test(hostname) || /^\d+\./.test(hostname)) {
    throw new Error('Configure absolute Hub data, TLS certificate and TLS key paths, and a lowercase remote DNS name.');
  }
  if (process.env.HUB_WORKER_FIXTURES === '1' && !rehearsal) {
    throw new Error('The remote deployment cannot expose synthetic fixtures.');
  }
  const [cert, key] = await Promise.all([readFile(certFile), privateKey(keyFile)]);
  const leaf = new X509Certificate(cert);
  if (!leaf.checkHost(hostname) || Date.now() < Date.parse(leaf.validFrom) || Date.now() >= Date.parse(leaf.validTo)) {
    throw new Error('The remote certificate must be valid for the configured DNS name.');
  }
  const server = createServer({ cert, key, minVersion: 'TLSv1.2', headersTimeout: 10_000, requestTimeout: 20_000 });
  const author = authoring ? await import('../author/service.mjs') : undefined;
  const managedSetup = authoring && process.env.HUB_REMOTE_MANAGED_SETUP === '1';
  const connect = managedSetup ? await import('../connect/service.mjs') : undefined;
  const hub = await startHub({ directory, port: hubPort, providerTokenDirectory: null, modules: {
    n8n, author, connect,
    deployment: { deploymentRoute: createDeploymentRoute({
      workerOrigin: () => server.listening ? new URL(`https://${hostname}:${server.address().port}`).origin : null,
      managedSetup,
      amount: process.env.HUB_REMOTE_MONTHLY_ESTIMATE,
      currency: process.env.HUB_REMOTE_ESTIMATE_CURRENCY,
    }) },
    workers: {
      startWorkers: args => workers.startWorkers({ ...args, remote: true }),
      workerRoute: args => workers.workerRoute({ ...args, remote: true }),
    },
  } });
  try {
    const [runtime, ui] = await Promise.all([auth(directory, 'runtime'), auth(directory, 'ui')]);
    const expected = hash(runtime);
    await new Promise((ok, fail) => server.once('error', fail).listen(port, bind, ok));
    const origin = new URL(`https://${hostname}:${server.address().port}`);
    server.on('request', async (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      try {
        if (request.headers.host !== origin.host || request.headers.origin !== undefined
            || !request.url?.startsWith(prefix)) {
          return json(response, 404, { error: 'Worker endpoint required.' });
        }
        const target = new URL(request.url, origin);
        if (!target.pathname.startsWith(prefix)) return json(response, 404, { error: 'Worker endpoint required.' });
        if (!timingSafeEqual(hash(request.headers.authorization ?? ''), expected)) {
          return json(response, 401, { error: 'Worker runtime credential required.' });
        }
        if (!['GET', 'POST'].includes(request.method)) return json(response, 405, { error: 'Method not allowed.' });
        if (target.pathname === healthPath) {
          if (request.method !== 'GET') return json(response, 405, { error: 'Method not allowed.' });
          const probe = await fetch(`${hub.origin}/api/health`, {
            // A readiness probe should leave the operator listener idle when it returns.
            headers: { authorization: ui, connection: 'close' }, redirect: 'error', signal: AbortSignal.timeout(2_000),
          });
          const state = probe.ok && await probe.json();
          const ready = state?.status === 'online' && state.workerRecovery === 'ready';
          return json(response, ready ? 200 : 503, {
            status: ready ? 'online' : 'degraded', deployment: 'remote',
            workerRecovery: ready ? 'ready' : 'unavailable',
          });
        }
        forward(request, response, hub.origin, target, runtime);
      } catch {
        if (!response.headersSent) {
          json(response, 503, { status: 'unavailable', error: 'The remote worker service did not respond.' });
        } else response.destroy();
      }
    });
    return { origin: origin.origin, operatorOrigin: hub.origin, close: async () => {
      await new Promise(ok => {
        server.close(ok);
        server.closeAllConnections();
      });
      await hub.close();
    } };
  } catch (error) {
    server.close();
    await hub.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.umask(0o077);
  const service = await startRemoteWorkerHost();
  console.log(`Automation Hub remote workers listening at ${service.origin}; operator Hub at ${service.operatorOrigin}`);
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
    if (closing) return;
    closing = true;
    await service.close();
    process.exit(0);
  });
}
