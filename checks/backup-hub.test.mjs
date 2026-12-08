import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { startHub } from '../hub/service.mjs';
import { backupHub, BusyHub, restoreHub } from '../maintenance/hub.mjs';

test('a quiescent Hub snapshot restores authenticated service access and retained data', async () => {
  const root = await mkdtemp(fileURLToPath(new URL('./.hub-backup-proof-', import.meta.url)));
  const source = join(root, 'source');
  const snapshot = join(root, 'snapshot');
  const restored = join(root, 'restored');
  let hub;
  try {
    hub = await startHub({ directory: source, port: 0, modules: {} });
    const token = await readFile(join(source, 'ui.token'), 'utf8');
    const reporter = await readFile(join(source, 'reporter.token'), 'utf8');
    const shortcut = {
      label: 'Restore rehearsal',
      url: 'https://vault.bitwarden.com/#/vault?itemId=47793153-5aff-44bd-be8a-221430c2bf45',
    };
    const request = (path, key, options = {}) => fetch(`${hub.origin}/api/${path}`, {
      ...options,
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    });
    assert.equal((await request('passwords', token, { method: 'POST', body: JSON.stringify(shortcut) })).status, 200);
    const initial = await (await request('summary', reporter)).json();
    await assert.rejects(backupHub(source, snapshot), BusyHub);
    await assert.rejects(lstat(snapshot), { code: 'ENOENT' });
    await hub.close();
    hub = null;

    const lease = new DatabaseSync(join(source, 'service-lock.sqlite'));
    try {
      lease.exec('BEGIN EXCLUSIVE');
      await assert.rejects(backupHub(source, snapshot), BusyHub);
    } finally {
      lease.close();
    }
    await backupHub(source, snapshot);
    await assert.rejects(lstat(join(snapshot, 'data', 'service-lock.sqlite')), { code: 'ENOENT' });
    await restoreHub(snapshot, restored);
    await assert.rejects(restoreHub(snapshot, restored), { code: 'EEXIST' });
    assert.equal((await lstat(join(restored, 'ui.token'))).mode & 0o777, 0o600);
    hub = await startHub({ directory: restored, port: 0, modules: {} });
    assert.equal((await request('health', token)).status, 200);
    assert.equal((await request('health', 'wrong')).status, 401);
    assert.equal((await request('passwords', reporter)).status, 403);
    assert.deepEqual(await (await request('summary', reporter)).json(), initial);
    const data = await (await request('passwords', token)).json();
    assert.equal(data.shortcuts.length, 1);
    assert.equal(data.shortcuts[0].url, shortcut.url);
    assert.equal(data.shortcuts[0].label, shortcut.label);
    await hub.close();
    hub = null;

    await writeFile(join(snapshot, 'data', 'ui.token'), 'tampered');
    const failed = join(root, 'failed');
    await assert.rejects(restoreHub(snapshot, failed), /File verification failed/u);
    await assert.rejects(lstat(failed), { code: 'ENOENT' });
  } finally {
    if (hub) await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
