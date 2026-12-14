import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openLedger } from '../hub/ledger.mjs';
import { approvedDefinition, controlRoute, recoverControlEvents } from '../hub/author/controls.mjs';
import { startObserver } from '../hub/n8n/service.mjs';

for (const key of Object.keys(process.env)) if (key.startsWith('HUB_')) delete process.env[key];

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'hub-provider-'));
  const ledger = openLedger(directory);
  const emit = event => ledger.emit('author', event);
  const close = startObserver({ directory, emit });
  t.after(async () => { await close(); ledger.close(); await rm(directory, { recursive: true, force: true }); });
  const record = { id: 'approved', name: 'Sample', versionId: 'v1', activeVersionId: 'v1', active: true,
    versionCounter: 2, isArchived: false, nodes: [], connections: {}, settings: {} };
  const transitions = [];
  const setActive = active => {
    record.active = active;
    record.activeVersionId = active ? record.versionId : null;
    const id = transitions.length + 1;
    transitions.unshift({ id, event: active ? 'activated' : 'deactivated', versionId: record.versionId, createdAt: String(id) });
  };
  setActive(true);
  const observer = { controls: true };
  const rows = new Map(Array.from({ length: 6 }, (_, index) => {
    const id = String(index + 1);
    return [id, { id, workflowId: record.id, workflowVersionId: record.versionId, mode: 'trigger',
      status: index === 0 ? 'waiting' : 'success' }];
  }));
  const native = { identity: 'b'.repeat(64), cutoverReady: false, idempotencyVerified: true, get: async () => structuredClone(record),
    executions: async () => [...rows.values()].reverse(), executionSummary: async id => rows.get(id),
    stop: async id => { rows.get(id).status = 'canceled'; },
    publish: async () => setActive(true), unpublish: async () => setActive(false),
    publicationEvents: async () => transitions.slice(0, 2) };
  const binding = { versionId: record.versionId,
    control: { id: randomUUID(), definition: approvedDefinition(record, native, observer) } };
  const request = (body, extra = {}) => controlRoute({ directory, workflowId: record.id, native, observer,
    binding, access: async () => {}, emit, body, ...extra });
  const command = async (action, fields = {}) => ({ action, commandId: randomUUID(), revision: (await request()).revision, ...fields });
  const events = () => ledger.route({ method: 'GET', path: '/api/events', query: new URLSearchParams() }).events;
  return { directory, record, native, rows, binding, request, command, setActive, transitions, events, emit };
}

test('a manual publication cycle retires the prior pause even if its native revision is identical', async t => {
  const f = await fixture(t);
  const pause = await f.command('pause');
  assert.equal((await f.request(pause)).status, 'accepted');
  const resume = await f.command('resume');
  f.setActive(true);
  assert.equal((await f.request()).state, 'active');
  f.setActive(false);
  const state = await f.request();
  assert.notEqual(resume.revision, state.revision);
  assert.equal(state.state, 'inactive');
  assert.ok(!state.actions.includes('resume'));
  await assert.rejects(f.request(resume), { status: 409 });
  await assert.rejects(f.request(await f.command('resume')), { status: 409 });
  assert.equal(f.record.active, false);
  assert.equal(f.transitions.length, 4);
});

test('missing or changed publication evidence withholds pause and resume', async t => {
  const f = await fixture(t);
  const active = await f.command('pause');
  const read = f.native.publicationEvents;
  f.native.publicationEvents = undefined;
  assert.ok(!(await f.request()).actions.includes('pause'));
  await assert.rejects(f.request(active), { status: 409 });
  assert.equal(f.record.active, true);
  f.native.publicationEvents = read;
  await f.request(active);
  const resume = await f.command('resume');
  f.native.publicationEvents = async () => { throw Error('unavailable'); };
  assert.ok(!(await f.request()).actions.includes('resume'));
  await assert.rejects(f.request(resume), { status: 409 });
  assert.equal(f.record.active, false);
});

test('exact inspection can find an older waiting run, and conflicting version evidence never permits Stop', async t => {
  const f = await fixture(t);
  assert.ok(!(await f.request()).actions.includes('stop'));
  const exact = await f.request(undefined, { lookup: '1' });
  assert.ok(exact.actions.includes('stop'));
  assert.deepEqual(exact.executions.map(run => run.id), ['1']);
  const input = await f.command('stop', { executionId: '1' });
  f.rows.get('1').workflowData = { versionId: 'other' };
  await assert.rejects(f.request(input), { status: 409 });
  delete f.rows.get('1').workflowData;
  f.rows.get('1').mode = 'manual';
  await assert.rejects(f.request(input), { status: 409 });
  f.rows.get('1').mode = 'trigger';
  assert.equal((await f.request(input)).status, 'accepted');
  assert.equal(f.rows.get('1').status, 'canceled');
  assert.equal(f.rows.get('2').status, 'success');
});

test('restart recovers a lost event once, before and after the feed commits, with no repeat execution', async t => {
  for (const committed of [false, true]) {
    const f = await fixture(t);
    const body = await f.command('pause');
    await assert.rejects(f.request(body, { emit: event => {
      if (committed) f.emit(event);
      throw Error('interrupted');
    } }), /interrupted/);
    assert.equal(f.events().length, committed ? 1 : 0);
    await recoverControlEvents(f.directory, f.emit);
    await recoverControlEvents(f.directory, f.emit);
    assert.equal(f.events().length, 1);
    assert.equal((await f.request(body)).status, 'accepted');
    assert.equal(f.transitions.length, 2);
    assert.equal(f.events().length, 1);
  }
});

test('a lost native response blocks further actions and same-ID retries never repeat the side effect', async t => {
  const f = await fixture(t);
  const input = await f.command('pause');
  f.native.unpublish = async () => { f.setActive(false); throw Error('connection interrupted'); };
  const answer = await f.request(input);
  assert.equal(answer.status, 'needs_reconciliation');
  assert.deepEqual(await f.request(input), answer);
  assert.deepEqual((await f.request()).actions, []);
  await assert.rejects(f.request(await f.command('resume')), { code: 'provider_reconcile' });
  assert.equal(f.transitions.length, 2);
});

test('changing the grant while a command is inspected prevents the write', async t => {
  const f = await fixture(t);
  let n = 0;
  await assert.rejects(f.request(await f.command('pause'), { access: async () => {
    if (++n > 1) throw Error('revoked');
  } }), /revoked/);
  assert.equal(f.transitions.length, 1);
  assert.equal(f.events().length, 0);
});
