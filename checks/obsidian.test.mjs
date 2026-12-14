import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareHandoff } from '../hub/knowledge/handoff.mjs';
import { readProject } from '../hub/knowledge/vault.mjs';
import { startHub } from '../hub/service.mjs';

const noteId = 'fixture-project';
const scope = 'Fixture owning scope';
const digest = value => createHash('sha256').update(value).digest('hex');
const note = (text, overrides = {}) => {
  const fields = { note_id: noteId, owner: 'Fixture', scope, state: 'current', generation: 2, source_revision: 'native-run-1', ...overrides };
  return '---\n' + Object.entries(fields).map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n') + '\n---\n' + text;
};

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'hub-obsidian-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [directory, vault, evidenceRoot] = ['data', 'vault', 'evidence'].map(part => join(root, part));
  await Promise.all([mkdir(directory, { mode: 0o700 }), mkdir(join(vault, 'Projects'), { recursive: true }), mkdir(evidenceRoot)]);
  const notePath = join(vault, 'Projects', 'Approved.md');
  const policyPath = join(directory, 'obsidian-policy.json');
  const policy = { version: 1, vault, owner: 'Fixture', projects: [{ noteId, note: 'Projects/Approved.md', scope, label: 'Fixture project', evidenceRoot }] };
  await writeFile(notePath, note('approved text'));
  await writeFile(join(vault, 'Projects', 'Unapproved.md'), note('private unrelated content', { note_id: 'other-project' }));
  return { directory, notePath, evidenceRoot, policy, policyPath };
}

test('only the local operator can retrieve an exact approved and currently scoped note', async t => {
  const f = await fixture(t);
  const hub = await startHub({ directory: f.directory, port: 0 });
  t.after(() => hub.close());
  const token = async role => (await readFile(join(f.directory, role + '.token'), 'utf8')).trim();
  const request = async (path, role, method = 'GET') => fetch(hub.origin + path, {
    method, headers: role ? { Authorization: 'Bearer ' + await token(role) } : {},
  });
  const endpoint = '/api/knowledge/' + noteId;
  assert.deepEqual(await (await request('/api/knowledge', 'ui')).json(), { projects: [] });
  await writeFile(f.policyPath, JSON.stringify(f.policy), { mode: 0o600 });
  assert.equal((await request(endpoint)).status, 401);
  assert.equal((await request(endpoint, 'runtime')).status, 403);
  assert.equal((await request(endpoint, 'reporter')).status, 403);
  assert.equal((await request(endpoint, 'ui', 'POST')).status, 405);
  assert.deepEqual(await (await request('/api/knowledge', 'ui')).json(), { projects: [{ noteId, label: 'Fixture project' }] });
  assert.equal((await request('/api/knowledge/other-project', 'ui')).status, 404);
  const result = await request(endpoint, 'ui');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const snapshot = await result.json();
  assert.equal(snapshot.body, 'approved text');
  assert.equal(snapshot.sha256, digest(await readFile(f.notePath)));
  assert.equal(snapshot.provenance.source_revision, 'native-run-1');
  await writeFile(f.notePath, note('moved to unrelated scope', { scope: 'another scope' }));
  assert.equal((await request(endpoint, 'ui')).status, 409);
  await rm(f.notePath);
  await symlink(join(f.policy.vault, 'Projects', 'Unapproved.md'), f.notePath);
  assert.equal((await request(endpoint, 'ui')).status, 409);
  assert.doesNotMatch(await (await request('/api/events', 'reporter')).text(), /approved text|private unrelated content|obsidian/i);
});

test('a sourced handoff binds the reviewed note and evidence and publishes at most one private candidate', async t => {
  const f = await fixture(t);
  await writeFile(f.policyPath, JSON.stringify(f.policy), { mode: 0o600 });
  const source = join(f.evidenceRoot, 'receipt.md');
  const inputPath = join(f.evidenceRoot, 'input.json');
  const outputPath = join(f.evidenceRoot, 'candidate.json');
  const snapshot = await readProject(f.directory, noteId);
  await writeFile(source, 'Native receipt');
  const input = {
    expected_sha256: snapshot.sha256, expected_generation: snapshot.generation, expected_policy_sha256: snapshot.policySha256,
    body: '# Project\n\nApproved decision linked to native-run-2 receipt.',
    source, source_sha256: digest('Native receipt'), source_revision: 'native-run-2',
    reason: 'Record the reviewed synthetic decision.', event_date: '2026-12-10',
  };
  await writeFile(inputPath, JSON.stringify(input), { mode: 0o600 });
  await writeFile(source, 'Changed receipt');
  await assert.rejects(prepareHandoff(f.directory, noteId, inputPath, outputPath), /reviewed evidence changed/);
  await writeFile(source, 'Native receipt');
  const results = await Promise.allSettled(Array.from({ length: 2 }, () => prepareHandoff(f.directory, noteId, inputPath, outputPath)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'EEXIST');
  assert.equal((await stat(outputPath)).mode & 0o777, 0o600);
  const { expected_policy_sha256, ...candidateInput } = input;
  assert.deepEqual(JSON.parse(await readFile(outputPath, 'utf8')), {
    version: 1, note: 'Projects/Approved.md', note_id: noteId, scope, source_kind: 'file', ...candidateInput,
  });
  assert.equal(digest(await readFile(f.notePath)), snapshot.sha256);
  const edited = join(f.policy.vault, 'Projects', 'Replacement.md');
  await writeFile(edited, note('manual edit with unchanged generation'));
  await rename(edited, f.notePath);
  await assert.rejects(prepareHandoff(f.directory, noteId, inputPath, outputPath), { code: 'KNOWLEDGE_STALE' });
  const candidate = await readFile(outputPath, 'utf8');
  assert.equal(JSON.parse(candidate).expected_sha256, snapshot.sha256);
  await writeFile(f.notePath, note('note with legacy state', { state: 'in-progress' }));
  const legacy = await readProject(f.directory, noteId);
  assert.equal(legacy.state, 'in-progress');
  await assert.rejects(prepareHandoff(f.directory, noteId, inputPath, outputPath), { code: 'KNOWLEDGE_STALE' });
  await writeFile(inputPath, JSON.stringify({ ...input, expected_sha256: legacy.sha256 }));
  const pending = outputPath + '.pending';
  await prepareHandoff(f.directory, noteId, inputPath, pending);
  assert.equal(JSON.parse(await readFile(pending, 'utf8')).expected_sha256, legacy.sha256);
  assert.equal(digest(await readFile(f.notePath)), legacy.sha256);
});
