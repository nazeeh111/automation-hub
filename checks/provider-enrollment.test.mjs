import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createAuthor } from '../hub/author/service.mjs';
import { configuration as observerConfig } from '../hub/n8n/client.mjs';
import { startHub } from '../hub/service.mjs';

const exec = promisify(execFile);
const path = '/api/connect/author-providers';
const clientId = 'workflow-companion';
const sample = { id: 'heartbeat', name: 'Fixture heartbeat', versionId: 'v1', state: 'inactive',
  nodes: [], connections: {}, settings: {} };

test('local operator enrolls a neutral author client without browser credentials or a service restart', async t => {
  const fixtures = resolve('.data/author-fixture');
  await mkdir(fixtures, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(fixtures, 'enrollment-'));
  let hub, resumeReads;
  t.after(async () => { resumeReads?.(); await hub?.close(); await rm(temp, { recursive: true, force: true }); });
  const directory = join(temp, 'state');
  const providerTokenDirectory = join(temp, 'tokens');
  const env = {
    HUB_N8N_URL: 'http://127.0.0.1:49786', HUB_N8N_API_KEY: 'fixture-read-key',
    HUB_AUTHOR_N8N_URL: 'http://127.0.0.1:49786', HUB_AUTHOR_N8N_API_KEY: 'fixture-write-key',
    HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-author-test',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const { instanceId } = observerConfig(process.env);
  const connection = { state: 'ready', instanceId };
  const native = { identity: 'f'.repeat(64), get: async id => id === sample.id && sample };
  const author = createAuthor({ studioCapabilities: () => ({ configured: true, nodeTypes: [] }) }, async () => native);
  let pauseProviderReads;
  hub = await startHub({ directory, providerTokenDirectory, port: 0, modules: {
    author: { ...author, async authorRoute(args) {
      const result = await author.authorRoute(args);
      if (args.role === `provider:${clientId}` && args.method === 'GET' && args.path === '/api/author') {
        await pauseProviderReads?.(args.query.get('view'), result);
      }
      return result;
    } },
    n8n: { n8nRoute({ path }) {
      if (path === '/api/n8n') return { connection, workflows: [sample] };
      if (path === '/api/n8n/workflows/heartbeat') return {
        connection, workflow: sample, executions: [], versions: [], observationState: 'observed',
        observations: { graph: { observationState: 'observed' } }, graph: { nodes: [], edges: [] },
      };
      return { runs: [] };
    } },
  } });
  const ui = await readFile(join(directory, 'ui.token'), 'utf8');
  const reporter = await readFile(join(directory, 'reporter.token'), 'utf8');
  const runtime = await readFile(join(directory, 'runtime.token'), 'utf8');
  const api = async (token, target = path, body, headers = {}, method = body ? 'POST' : 'GET') => {
    const response = await fetch(hub.origin + target, {
      method, headers: { authorization: `Bearer ${token}`,
        'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  assert.deepEqual((await api(ui)).data, { clients: [], origin: hub.origin });
  assert.equal((await api('', path)).status, 401);
  for (const token of [runtime, reporter]) {
    assert.equal((await api(token)).status, 403);
    assert.equal((await api(token, path, { id: 'forbidden' })).status, 403);
  }
  assert.equal((await api(ui, path, { id: 'forbidden' }, { origin: 'https://other.example' })).status, 403);
  assert.equal((await api(ui, path, { id: '../outside' })).status, 400);
  assert.equal((await api(ui, path, { id: 'altered-path', tokenPath: '/tmp' })).status, 400);

  let browser, page;
  const tokenFile = join(providerTokenDirectory, clientId + '.token');
  if (process.env.HUB_CHECK_PROVIDER_BROWSER === '1') {
    const { chromium } = await import('playwright');
    browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    page = await context.newPage();
    await page.addInitScript(token => sessionStorage.setItem('automation-hub-session', token), ui);
    await page.goto(hub.origin + '/#automations?view=setup');
    await page.getByText('Manage author clients', { exact: true }).click();
    await page.getByText('No author clients enrolled.', { exact: true }).waitFor();
    await page.getByRole('textbox', { name: 'Client name' }).fill(clientId);
    const [receipt] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === 'POST'),
      page.getByRole('button', { name: 'Enroll author client' }).click(),
    ]);
    assert.equal(receipt.status(), 200);
    const token = (await readFile(tokenFile, 'utf8')).trim();
    assert(!(await receipt.text()).includes(token));
    await page.getByText(`${clientId} · Enrolled · 0 workflow grants`, { exact: true }).click();
    await page.getByRole('button', { name: 'Copy client command' }).click();
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    assert(clipboard.includes(`${clientId} list`) && !clipboard.includes(token));
    await page.getByRole('combobox', { name: 'Grant access to an existing workflow' }).selectOption(sample.id);
    if (process.env.HUB_PROVIDER_SCREENSHOT) {
      await page.getByRole('region', { name: 'Author clients' }).screenshot({ path: process.env.HUB_PROVIDER_SCREENSHOT });
    }
    await page.getByRole('link', { name: 'Open provider access' }).click();
    await page.getByRole('button', { name: `Grant ${clientId}` }).click();
    await page.getByText(`Granted ${clientId} access to this version.`, { exact: true }).waitFor();
  } else {
    const created = await api(ui, path, { id: clientId });
    assert.equal(created.status, 200);
    assert.match(created.data.clients[0].revision, /^[a-f0-9-]{36}$/);
    assert.deepEqual(created.data.clients.map(({ revision, ...client }) => client),
      [{ id: clientId, conventionalToken: true, workflowCount: 0 }]);
  }

  const token = (await readFile(tokenFile, 'utf8')).trim();
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
  assert.equal((await stat(providerTokenDirectory)).mode & 0o777, 0o700);
  assert.equal((await api(token, path)).status, 403);
  assert.equal((await api(token, path, { id: 'forbidden' })).status, 403);
  assert.equal((await api(ui, path, { id: clientId })).status, 409);
  assert.equal((await readFile(tokenFile, 'utf8')).trim(), token);
  const createdStates = await Promise.all([api(ui, path, { id: 'concurrent' }), api(ui, path, { id: 'concurrent' })]);
  assert.deepEqual(createdStates.map(response => response.status).sort(), [200, 409]);
  const existingFile = join(providerTokenDirectory, 'reserved.token');
  await writeFile(existingFile, 'Existing private file', { mode: 0o600 });
  assert.equal((await api(ui, path, { id: 'reserved' })).status, 409);
  assert.equal(await readFile(existingFile, 'utf8'), 'Existing private file');
  const state = await api(ui);
  assert(!JSON.stringify(state.data).includes(token));
  assert.equal(state.data.clients.find(client => client.id === clientId).workflowCount, browser ? 1 : 0);
  assert.deepEqual(state.data.clients.map(client => client.id), [clientId, 'concurrent']);

  const cli = (command, id, input) => {
    const child = exec(process.execPath, ['hub/author-client.mjs', clientId, command, ...(id ? [id] : [])], {
      env: { ...process.env, HUB_AUTHOR_TOKEN_FILE: tokenFile, HUB_AUTHOR_ORIGIN: hub.origin },
    });
    child.child.stdin.end(input && JSON.stringify(input));
    return child.then(output => JSON.parse(output.stdout));
  };
  assert.deepEqual((await cli('grants')).workflowIds, browser ? [sample.id] : []);
  const id = randomUUID();
  await cli('create', null, { id, request: 'Emit a heartbeat.', criteria: ['Output the ready state.'] });
  assert.equal((await cli('inspect', id)).provider, clientId);
  assert.equal((await api(ui, `/api/author/${id}`)).data.provider, clientId);
  assert.equal((await api(token, `/api/author/${id}/publish`, { approved: true })).status, 403);

  const grantPath = '/api/author/provider-grants';
  const selection = { workflowId: sample.id, instanceId, versionId: sample.versionId };
  async function grant() {
    const current = await api(ui, `${grantPath}?${new URLSearchParams(selection)}`);
    assert.equal(current.status, 200);
    const result = await api(ui, grantPath, { ...selection, providerId: clientId,
      granted: true, expectedRevision: current.data.revision });
    assert.equal(result.status, 200);
  }
  if (!browser) await grant();
  const targetedId = randomUUID();
  await cli('create', null, { id: targetedId, request: 'Retain the native heartbeat.', criteria: ['Output the ready state.'],
    workflowId: sample.id, nativeVersionId: sample.versionId });

  const client = state.data.clients.find(client => client.id === clientId);
  const payload = { id: clientId, expectedRevision: client.revision };
  const revoke = (credential, body = payload, headers = {}) => api(credential, path, body, headers, 'DELETE');
  for (const wrongRole of [runtime, reporter, token]) assert.equal((await revoke(wrongRole)).status, 403);
  assert.equal((await revoke('')).status, 401);
  assert.equal((await revoke(ui, payload, { origin: 'https://other.example' })).status, 403);
  assert.equal((await revoke(ui, { ...payload, tokenPath: '/tmp' })).status, 400);
  assert.equal((await revoke(ui, { ...payload, expectedRevision: randomUUID() })).status, 409);
  const readsReady = Promise.withResolvers();
  const resume = Promise.withResolvers();
  resumeReads = resume.resolve;
  const held = new Map();
  pauseProviderReads = (view, result) => {
    held.set(view, result);
    if (held.size === 2) readsReady.resolve();
    return resume.promise;
  };
  const pendingReads = ['grants', 'library'].map(view => api(token, `/api/author?view=${view}`));
  await Promise.race([readsReady.promise, Promise.race(pendingReads).then(() => {
    assert.fail('Provider responded before the revocation test could hold both reads');
  })]);
  assert.deepEqual(held.get('grants').workflowIds, [sample.id]);
  assert(held.get('library').requests.some(record => record.id === id));
  if (page) {
    await page.goto(hub.origin + '/#automations?view=setup');
    await page.getByText('Manage author clients', { exact: true }).click();
    const clientSummary = page.getByText(`${clientId} · Enrolled · 1 workflow grant`, { exact: true });
    await clientSummary.click();
    await clientSummary.locator('..').getByText('Revoke author client', { exact: true }).click();
    assert.equal((await api(token, `/api/author/${id}`)).status, 200, 'Opening confirmation must not revoke');
    await page.getByRole('button', { name: `Confirm revocation of ${clientId}`, exact: true }).click();
    await page.getByRole('status').filter({ hasText: `Revoked ${clientId}. Its requests remain in Studio.` }).waitFor();
  } else {
    const revoked = await revoke(ui);
    assert.equal(revoked.status, 200);
    assert.deepEqual(revoked.data.revoked, { id: clientId });
    assert(!JSON.stringify(revoked.data).includes(token));
  }
  pauseProviderReads = null;
  resumeReads();
  for (const response of await Promise.all(pendingReads)) {
    assert.equal(response.status, 401);
    assert.deepEqual(response.data, { error: 'Author provider enrollment changed.' });
  }
  assert.equal((await api(token, '/api/author?view=grants')).status, 401);
  await assert.rejects(readFile(tokenFile, 'utf8'), { code: 'ENOENT' });
  assert.equal((await api(ui, `/api/author/${id}`)).status, 200);
  assert.equal((await api(ui, `/api/author/${targetedId}`)).status, 200);
  const reenrolled = await api(ui, path, { id: clientId });
  assert.equal(reenrolled.status, 200);
  const newClient = reenrolled.data.clients.find(client => client.id === clientId);
  assert.notEqual(newClient.revision, client.revision);
  assert.equal(newClient.workflowCount, 0);
  assert.notEqual((await readFile(tokenFile, 'utf8')).trim(), token);
  assert.equal((await api(token, '/api/author?view=grants')).status, 401);
  assert.equal((await revoke(ui)).status, 409);
  assert.deepEqual((await cli('grants')).workflowIds, []);
  await grant();
  assert.deepEqual((await cli('grants')).workflowIds, [sample.id]);
  for (const oldId of [id, targetedId]) await assert.rejects(cli('inspect', oldId), /request_not_found/);
  assert.deepEqual((await cli('list')).requests, []);
  const replacementId = randomUUID();
  await cli('create', null, { id: replacementId, request: 'New enrollment heartbeat.', criteria: ['Output ready.'] });

  const concurrentClient = state.data.clients.find(client => client.id === 'concurrent');
  const concurrentFile = join(providerTokenDirectory, 'concurrent.token');
  await writeFile(concurrentFile, 'Unrelated private file', { mode: 0o600 });
  const concurrentPayload = { id: concurrentClient.id, expectedRevision: concurrentClient.revision };
  const revocations = await Promise.all([revoke(ui, concurrentPayload), revoke(ui, concurrentPayload)]);
  assert.deepEqual(revocations.map(response => response.status).sort(), [200, 409]);
  assert.equal(await readFile(concurrentFile, 'utf8'), 'Unrelated private file');

  await hub.close();
  hub = null;
  hub = await startHub({ directory, providerTokenDirectory: null, port: 0, modules: { author } });
  assert.equal((await api(ui)).status, 404);
  assert.equal((await api(ui, path, { id: 'remote-enrollment' })).status, 404);
  assert.equal((await revoke(ui, { id: clientId, expectedRevision: newClient.revision })).status, 404);
  assert.equal((await cli('inspect', replacementId)).provider, clientId);
});
