import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createDeploymentRoute, discoverGatewayMcp } from '../hub/connect/deployment.mjs';
import { startHub } from '../hub/service.mjs';

const path = '/api/deployment';
const origin = 'https://workers.example.test:8443';

test('deployment estimates require an explicit valid amount and currency', async () => {
  const request = { path, method: 'GET', role: 'ui', workerRecovery: 'unavailable' };
  for (const [amount, currency] of [[undefined, 'USD'], ['1', undefined], ['1', 'ZZZ'], ['-1', 'USD'], ['1e2', 'USD']]) {
    const deploy = createDeploymentRoute({ workerOrigin: () => null, amount, currency });
    const result = await deploy(request);
    assert.equal(result.monthlyEstimate, null);
    assert.deepEqual(result.runtime, { listener: 'unavailable', origin: null, workerRecovery: 'unavailable' });
  }
  const deploy = createDeploymentRoute({ workerOrigin: () => origin, amount: '0', currency: 'EUR' });
  assert.deepEqual((await deploy(request)).monthlyEstimate, { amount: '0', currency: 'EUR' });
});

test('only the authenticated operator Hub can read deployment diagnostics', async t => {
  const directory = await mkdtemp(fileURLToPath(new URL('./.deployment-', import.meta.url)));
  let hub;
  t.after(async () => {
    await hub?.close();
    await rm(directory, { recursive: true, force: true });
  });
  hub = await startHub({ directory, port: 0, modules: {} });
  const getToken = role => readFile(join(directory, `${role}.token`), 'utf8');
  const [ui, reporter, runtime] = await Promise.all(['ui', 'reporter', 'runtime'].map(getToken));
  const read = (token, method = 'GET') => fetch(`${hub.origin}${path}`, {
    method, headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  assert.equal((await read()).status, 401);
  assert.equal((await read(reporter)).status, 403);
  assert.equal((await read(runtime)).status, 403);
  assert.equal((await read(ui, 'POST')).status, 405);
  assert.deepEqual(await (await read(ui)).json(), { deployment: 'local' });
  await hub.close();
  hub = undefined;

  hub = await startHub({
    directory, port: 0, modules: {
      deployment: { deploymentRoute: createDeploymentRoute({ workerOrigin: () => origin, amount: '18.25', currency: 'USD' }) },
      workers: { startWorkers: () => { throw new Error('Synthetic recovery failure'); } },
    },
  });
  const { observedAt, ...value } = await (await read(ui)).json();
  assert.ok(Number.isFinite(Date.parse(observedAt)));
  assert.deepEqual(value, {
    deployment: 'remote',
    runtime: { listener: 'listening', origin, workerRecovery: 'unavailable' },
    monthlyEstimate: { amount: '18.25', currency: 'USD' },
  });
});

test('managed MCP discovery accepts only an enabled gateway with a DNS hostname', async () => {
  const discover = (...lines) => discoverGatewayMcp(async () => ({ stdout: lines.map(line => JSON.stringify(line)).join('\n') }));
  assert.equal(await discover('HUB_PUBLIC_MCP=1', 'HUB_PUBLIC_HOST=Cloud.example.test'), 'https://cloud.example.test/mcp-server/http');
  for (const host of ['127.0.0.1', 'with:password@example.test', 'example.test/path', 'localhost', 'bad..host']) {
    assert.equal(await discover('HUB_PUBLIC_HOST=' + host, 'HUB_PUBLIC_MCP=1'), null);
  }
  assert.equal(await discover('HUB_PUBLIC_HOST=example.test', 'HUB_PUBLIC_MCP=0'), null);
  assert.equal(await discover(), null);
  assert.equal(await discoverGatewayMcp(async () => { throw new Error('Docker offline'); }), null);
});
