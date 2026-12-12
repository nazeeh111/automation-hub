import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import * as n8n from '../hub/n8n/service.mjs';
import { startHub } from '../hub/service.mjs';
import { backupHub, BusyHub, restoreHub } from '../maintenance/hub.mjs';

test('a quiescent Hub snapshot restores workflow preferences and redacted n8n observations', async () => {
  const root = await mkdtemp(fileURLToPath(new URL('./.hub-backup-proof-', import.meta.url)));
  const source = join(root, 'source');
  const snapshot = join(root, 'snapshot');
  const restored = join(root, 'restored');
  const apiKey = 'backup-fixture-key';
  const workflowId = 'backup-workflow';
  const executionId = 'backup-execution';
  const responses = {
    '/api/v1/discover': { data: { scopes: [], resources: {} } },
    '/api/v1/workflows': { data: [{ id: workflowId, name: apiKey, active: false, versionId: 'fixture-version' }] },
    '/api/v1/executions': { data: [{ id: executionId, workflowId, status: 'success', mode: 'manual' }] },
  };
  const fixture = createServer((incoming, outgoing) => {
    const body = responses[incoming.url.split('?')[0]];
    if (incoming.method !== 'GET' || incoming.headers['x-n8n-api-key'] !== apiKey || !body) {
      outgoing.writeHead(404).end();
      return;
    }
    outgoing.setHeader('Content-Type', 'application/json').end(JSON.stringify(body));
  });
  const env = {
    HUB_N8N_URL: undefined, HUB_N8N_API_KEY: apiKey, HUB_N8N_INSTANCE_ID: 'backup-fixture',
    HUB_N8N_MCP_TOKEN: undefined, HUB_N8N_CONTROLS: '0',
  };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  let hub;
  try {
    await once(fixture.listen(0, '127.0.0.1'), 'listening');
    env.HUB_N8N_URL = `http://127.0.0.1:${fixture.address().port}`;
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    hub = await startHub({ directory: source, port: 0, modules: { n8n } });
    const token = await readFile(join(source, 'ui.token'), 'utf8');
    const reporter = await readFile(join(source, 'reporter.token'), 'utf8');
    const request = (path, key, options = {}) => fetch(`${hub.origin}/api/${path}`, {
      ...options,
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    });
    const refresh = await request('n8n/refresh', token, { method: 'POST' });
    assert.equal(refresh.status, 200);
    const observation = await refresh.json();
    assert.equal(observation.observationState, 'observed');
    const workflow = observation.workflows.find(row => row.id === workflowId);
    assert.equal(workflow.name, '[redacted]');
    assert.equal(workflow.latestExecution.id, executionId);
    const favorite = { kind: 'workflow', instanceId: observation.connection.instanceId, id: workflow.id };
    const settings = { theme: 'dark', sidebarCollapsed: true };
    const put = { method: 'PUT', body: JSON.stringify({ ...settings, favorite: { ...favorite, enabled: true } }) };
    const saved = await request('preferences', token, put);
    assert.equal(saved.status, 200);
    const preferences = { ...settings, favorites: [favorite], collapsedGroups: [] };
    assert.deepEqual(await saved.json(), preferences);
    const events = await request('events', reporter);
    assert.equal(events.status, 200);
    const initialFeed = await events.json();
    const execution = initialFeed.events.find(event => event.source === 'n8n' && event.kind === 'execution');
    assert.equal(execution?.status, 'success');
    assert.match(execution.reference, /^[a-f0-9]{64}$/u);
    for (const privateValue of [apiKey, workflowId, executionId, env.HUB_N8N_URL]) {
      assert.equal(JSON.stringify(initialFeed).includes(privateValue), false);
    }
    await assert.rejects(backupHub(source, snapshot), BusyHub);
    await assert.rejects(lstat(snapshot), { code: 'ENOENT' });
    await hub.close();
    hub = null;
    await mkdir(join(source, 'browser-sessions'), { mode: 0o700 });
    await writeFile(join(source, 'browser-sessions', 'synthetic-cookie'), 'local account session', { mode: 0o600 });
    const approval = join(source, 'transfer-approvals', 'transfer.example');
    await mkdir(approval, { recursive: true, mode: 0o700 });
    await writeFile(join(approval, 'destination.token'), 'local transfer token', { mode: 0o600 });

    const lease = new DatabaseSync(join(source, 'service-lock.sqlite'));
    try {
      lease.exec('BEGIN EXCLUSIVE');
      await assert.rejects(backupHub(source, snapshot), BusyHub);
    } finally {
      lease.close();
    }

    const holder = spawn(process.execPath, ['-e', `
      require('node:fs').openSync(process.argv[1], 'r');
      process.on('disconnect', () => process.exit(0));
      process.send('ready');
    `, join(source, 'ui.token')], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = once(holder, 'exit');
    try {
      const [ready] = await Promise.race([once(holder, 'message'), exited]);
      assert.equal(ready, 'ready');
      await assert.rejects(backupHub(source, snapshot), /a process still has the data tree open/u);
      await assert.rejects(lstat(snapshot), { code: 'ENOENT' });
    } finally {
      if (holder.connected) holder.disconnect();
      await exited;
    }
    await backupHub(source, snapshot);
    await assert.rejects(lstat(join(snapshot, 'data', 'service-lock.sqlite')), { code: 'ENOENT' });
    await assert.rejects(lstat(join(snapshot, 'data', 'browser-sessions')), { code: 'ENOENT' });
    await assert.rejects(lstat(join(snapshot, 'data', 'transfer-approvals')), { code: 'ENOENT' });
    await restoreHub(snapshot, restored);
    await assert.rejects(restoreHub(snapshot, restored), { code: 'EEXIST' });
    assert.equal((await lstat(join(restored, 'ui.token'))).mode & 0o777, 0o600);
    const beforeUpgrade = join(root, 'before-upgrade');
    await assert.rejects(backupHub(restored, beforeUpgrade), BusyHub);
    await backupHub(restored, beforeUpgrade, { initializeLease: true });
    assert.deepEqual(JSON.parse(await readFile(join(beforeUpgrade, 'manifest.json'))).files,
      JSON.parse(await readFile(join(snapshot, 'manifest.json'))).files);
    assert.equal((await lstat(join(restored, 'service-lock.sqlite'))).mode & 0o777, 0o600);
    await assert.rejects(lstat(join(beforeUpgrade, 'data', 'service-lock.sqlite')), { code: 'ENOENT' });
    await backupHub(restored, join(root, 'retained-data'), { initializeLease: true });
    delete process.env.HUB_N8N_API_KEY;
    hub = await startHub({ directory: restored, port: 0, modules: { n8n } });
    assert.equal((await request('health', token)).status, 200);
    assert.equal((await request('preferences', 'wrong')).status, 401);
    assert.equal((await request('preferences', reporter)).status, 403);
    assert.equal((await request('preferences', reporter, put)).status, 403);
    assert.equal((await request('n8n', reporter)).status, 403);
    const persisted = await request('preferences', token);
    assert.equal(persisted.status, 200);
    assert.deepEqual(await persisted.json(), preferences);
    const offline = await request('n8n', token);
    assert.equal(offline.status, 200);
    const restoredObservation = await offline.json();
    assert.equal(restoredObservation.observationState, 'offline');
    assert.equal(restoredObservation.observedAt, observation.observedAt);
    const restoredWorkflow = restoredObservation.workflows.find(row => row.id === favorite.id);
    assert.equal(restoredWorkflow.name, '[redacted]');
    assert.equal(restoredWorkflow.latestExecution.id, executionId);
    const restoredFeed = await request('events', reporter);
    assert.equal(restoredFeed.status, 200);
    assert.deepEqual(await restoredFeed.json(), initialFeed);
    await hub.close();
    hub = null;

    await writeFile(join(snapshot, 'data', 'ui.token'), 'tampered');
    const failed = join(root, 'failed');
    await assert.rejects(restoreHub(snapshot, failed), /File verification failed/u);
    await assert.rejects(lstat(failed), { code: 'ENOENT' });
  } finally {
    if (hub) await hub.close();
    if (fixture.listening) await new Promise(resolve => fixture.close(resolve));
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
