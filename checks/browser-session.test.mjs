import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sessionPaths, uploadFile } from '../hub/workers/browser-session/files.mjs';
import { browserSessionPolicy, sha256 } from '../hub/workers/browser-session/policy.mjs';

const account = 'browser-proof@example.invalid';
const sample = {
  origin: 'https://portal.example.test', account, login: '/login', ready: '/ready', accountElement: 'account',
  operation: { type: 'download', filename: 'copy.txt', path: '/export' },
};

test('browser policy rejects an unrelated origin, disguised paths and unapproved files', () => {
  const hosts = ['portal.example.test'];
  assert.equal(browserSessionPolicy(sample, hosts).origin, sample.origin);
  assert.deepEqual(browserSessionPolicy(sample, hosts).scriptRoutes, []);
  assert.equal(browserSessionPolicy(sample, hosts).approval, 'per-item');
  assert.equal(browserSessionPolicy({ ...sample, approval: 'standing',
    operation: { ...sample.operation, sha256: sha256('file') } }, hosts).approval, 'standing');
  for (const candidate of [
    { ...sample, origin: 'https://another.example.test' },
    { ...sample, origin: 'http://127.0.0.1:4123' },
    { ...sample, origin: 'https://portal.example.test/user' },
    { ...sample, login: '/x/../login' },
    { ...sample, login: '/log%69n' },
    { ...sample, scriptRoutes: ['/assets/*.js'] },
    { ...sample, approval: 'standing' },
    { ...sample, approval: true },
    { ...sample, operation: { ...sample.operation, filename: '../copy.txt' } },
    { ...sample, operation: { ...sample.operation, filename: 'program.exe' } },
  ]) assert.throws(() => browserSessionPolicy(candidate, hosts));
});

test('upload reads only a private, approved, bounded inbox file', async t => {
  const directory = await mkdtemp(join(process.env.WORKER_PROOF_TMP ?? tmpdir(), 'browser-files-proof-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = await sessionPaths(directory, sample);
  assert.notEqual((await sessionPaths(directory, { ...sample, origin: 'https://other.example.test' })).profile, files.profile);
  assert.notEqual((await sessionPaths(directory, { ...sample, account: 'other@example.invalid' })).profile, files.profile);
  const data = Buffer.from('Approved text');
  const operation = { filename: 'source.txt', sha256: sha256(data) };
  const target = join(files.inbox, operation.filename);
  const outside = join(directory, 'private-outside.txt');
  await writeFile(outside, data, { mode: 0o600 });
  await symlink(outside, target);
  await assert.rejects(uploadFile(files, operation), { code: 'BROWSER_SESSION_FILE' });
  await rm(target);
  await writeFile(target, data, { mode: 0o644 });
  await chmod(target, 0o644);
  await assert.rejects(uploadFile(files, operation), { code: 'BROWSER_SESSION_FILE' });
  await chmod(target, 0o600);
  assert.deepEqual((await uploadFile(files, operation)).buffer, data);
  await assert.rejects(uploadFile(files, { ...operation, sha256: sha256('changed') }), { code: 'BROWSER_SESSION_FILE' });
  await writeFile(target, Buffer.alloc(1024 * 1024 + 1, 97));
  await assert.rejects(uploadFile(files, operation), { code: 'BROWSER_SESSION_FILE' });
});
