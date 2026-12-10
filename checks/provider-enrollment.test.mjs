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
  let hub;
  t.after(async () => { await hub?.close(); await rm(temp, { recursive: true, force: true }); });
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
  hub = await startHub({ directory, providerTokenDirectory, port: 0, modules: {
    author,
    n8n: { n8nRoute({ path }) {
      if (path === '/api/n8n') return { connection, workflows: [sample] };
      if (path === '/api/n8n/workflows/heartbeat') return {
        connection, workflow: sample, executions: [], versions: [], observationState: 'observed',
      };
      return { runs: [] };
    } },
  } });
  const ui = await readFile(join(directory, 'ui.token'), 'utf8');
  const reporter = await readFile(join(directory, 'reporter.token'), 'utf8');
  const runtime = await readFile(join(directory, 'runtime.token'), 'utf8');
  const api = async (token, target = path, body, headers = {}) => {
    const response = await fetch(hub.origin + target, {
      method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`,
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

  let browser;
  const tokenFile = join(providerTokenDirectory, clientId + '.token');
  if (process.env.HUB_CHECK_PROVIDER_BROWSER === '1') {
    const { chromium } = await import('playwright');
    browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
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
    assert.deepEqual(created.data.clients, [{ id: clientId, conventionalToken: true, workflowCount: 0 }]);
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

  await hub.close();
  hub = null;
  hub = await startHub({ directory, providerTokenDirectory: null, port: 0, modules: { author } });
  assert.equal((await api(ui)).status, 404);
  assert.equal((await api(ui, path, { id: 'remote-enrollment' })).status, 404);
  assert.equal((await cli('inspect', id)).provider, clientId);
});
