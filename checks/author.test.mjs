import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { authorConfig } from '../hub/author/n8n.mjs';
import { createAuthorRoute } from '../hub/author/service.mjs';

test('publication configuration accepts only a dedicated loopback n8n container', () => {
  const env = {
    HUB_AUTHOR_N8N_URL: 'http://127.0.0.1:15679',
    HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-author-fixture',
    HUB_AUTHOR_N8N_API_KEY: 'synthetic',
  };
  assert.equal(authorConfig(env).origin, 'http://127.0.0.1:15679');
  for (const url of [
    'https://n8n.example.com', 'http://127.0.0.1:15679/api/v1', 'http://localhost:15679',
    'http://username:password@127.0.0.1:15679', 'http://127.0.0.1:15679/?redirect=elsewhere',
  ]) {
    assert.equal(authorConfig({ ...env, HUB_AUTHOR_N8N_URL: url }), null);
  }
  assert.equal(authorConfig({ ...env, HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-n8n-fixture' }), null);
  assert.equal(authorConfig({ ...env, HUB_N8N_API_KEY: env.HUB_AUTHOR_N8N_API_KEY }), null);
  assert.equal(authorConfig({ ...env, HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-engine-local-n8n-1' }).target, 'production');
});

test('private authoring persists requests independently of the native runtimes', async t => {
  const root = resolve('.data', 'author-fixture');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'test-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const studio = { studioCapabilities: () => ({ configured: false, isolated: true, nodeTypes: [] }) };
  const route = createAuthorRoute(studio);
  const events = [];
  const call = (method, path, body, role = 'ui') =>
    route({ method, path, body, role, directory, query: new URLSearchParams(), emit: event => events.push(event) });
  assert.equal(await call('GET', '/api/other'), undefined);
  await assert.rejects(call('GET', '/api/author', undefined, 'reporter'), { status: 403 });
  await assert.rejects(call('POST', '/api/author', { request: 'Emit an item.', criteria: [] }), { status: 400 });
  const created = await call('POST', '/api/author', {
    request: 'Emit an item.', criteria: ['The item is emitted.'],
  });
  assert.equal(created.status, 'requested');
  assert.equal(created.draft, null);
  assert.equal((await call('GET', '/api/author')).capabilities.configured, false);
  assert.deepEqual((await call('GET', '/api/author')).requests, [created]);
  assert.equal((await stat(join(directory, 'author', `${created.id}.json`))).mode & 0o777, 0o600);
  assert.deepEqual(events.map(event => event.status), ['created']);
});
