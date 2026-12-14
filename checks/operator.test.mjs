import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { configuration, mcpTools } from '../hub/n8n/client.mjs';
import { CommandBook, commandIntent, singleTrigger } from '../hub/n8n/commands.mjs';
import { schedules, workflow } from '../hub/n8n/projection.mjs';
import { cronFields, occurrences, upcoming } from '../hub/n8n/schedule.mjs';
import { n8nRoute, runTriggers, startObserver } from '../hub/n8n/service.mjs';
import { readPublishedState } from '../hub/author/n8n.mjs';

const config = configuration({ HUB_N8N_URL: 'https://studio.invalid' });
const { instanceId } = config;
const revision = 'a'.repeat(64);
test('activation waits only for native readback and never mistakes a null live version for a live workflow', async () => {
  const pending = { active: true, activeVersionId: 'draft', publicationStatus: { status: 'in_progress', liveVersionId: null } };
  let reads = 0;
  const delays = [];
  const settled = await readPublishedState(async () => ++reads < 3 ? pending :
    { ...pending, publicationStatus: { status: 'published', liveVersionId: 'live' } }, ms => delays.push(ms));
  assert.equal(settled.activeVersionId, 'live');
  assert.deepEqual(delays, [200, 400]);
  const stopped = await readPublishedState(async () => ({ ...pending, publicationStatus: { status: 'not_published', liveVersionId: null } }));
  assert.equal(stopped.active, false);
  assert.equal(stopped.activeVersionId, null);
  await assert.rejects(readPublishedState(() => pending, () => {}), { code: 'native_publication_pending' });
  await assert.rejects(readPublishedState(() => ({ publicationStatus: {} })), { code: 'native_publication_unknown' });
});
const makeRun = (options = {}) => commandIntent(instanceId, 'run', 'workflow', null, {
  commandId: randomUUID(), revision, ...options,
});

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'hub-operator-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('a lost run receipt survives restart, blocks equivalent commands, and requires explicit operator review', async t => {
  const directory = await scratch(t);
  const first = makeRun();
  const explicit = makeRun({ triggerNodeName: 'Schedule' });
  const book = new CommandBook(directory);
  book.reserve(first);
  book.close();
  const restored = new CommandBook(directory);
  try {
    assert.equal(restored.read(first).status, 'needs_reconciliation');
    assert.throws(() => restored.reserve(explicit), { code: 'N8N_COMMAND_CONFLICT' });
    assert.throws(() => restored.reserve(makeRun({ revision: 'b'.repeat(64) })), { code: 'N8N_COMMAND_CONFLICT' });
    const [receipt] = restored.unresolved(instanceId);
    assert.equal(receipt.commandId, first.commandId);
    assert.equal(receipt.workflowId, 'workflow');
    assert.deepEqual(restored.unresolved('different'), []);
    assert.deepEqual(restored.unresolved(instanceId, 'different'), []);
    const review = { instanceId, commandId: first.commandId, confirmed: true };
    assert.throws(() => restored.review(instanceId, 'workflow', null, { ...review, confirmed: false }), { code: 'N8N_CONFIRM' });
    assert.throws(() => restored.review('another-instance', 'workflow', null, review), { code: 'N8N_CONFIRM' });
    assert.throws(() => restored.review(instanceId, 'workflow', '42', review), { code: 'N8N_COMMAND_CONFLICT' });
    const result = restored.review(instanceId, 'workflow', null, review);
    assert.deepEqual(restored.review(instanceId, 'workflow', null, review), result);
    assert.deepEqual(restored.unresolved(instanceId), []);
    assert.equal(restored.reserve(first).status, 'needs_reconciliation', 'review never replays or fabricates an outcome');
    assert.equal(restored.read(first).reviewedAt, result.reviewedAt);
    assert.equal(restored.reserve(explicit), null);
    restored.finish(explicit, 'accepted', 'execution');
    assert.throws(() => restored.reserve(singleTrigger(makeRun(), 'Schedule')), { code: 'N8N_COMMAND_CONFLICT' });
  } finally { restored.close(); }
});

test('pre-upgrade retry receipts can be reviewed without modifying the original ledger row', async t => {
  const directory = await scratch(t);
  const retry = commandIntent(instanceId, 'retry', 'workflow', '42', { commandId: randomUUID(), revision });
  const db = new DatabaseSync(join(directory, 'n8n-commands.sqlite'));
  db.exec('CREATE TABLE commands (command_id TEXT PRIMARY KEY,target TEXT NOT NULL,intent TEXT NOT NULL,status TEXT NOT NULL,execution_id TEXT,updated_at INTEGER NOT NULL)');
  db.prepare('INSERT INTO commands VALUES (?,?,?,?,?,?)').run(retry.commandId, retry.target, retry.intent, 'needs_reconciliation', null, 1000);
  db.close();
  const book = new CommandBook(directory);
  try {
    assert.deepEqual(book.unresolved(instanceId, 'workflow'), []);
    assert.equal(book.unresolved(instanceId, 'workflow', '42')[0].commandId, retry.commandId);
  } finally { book.close(); }
  const before = { ...process.env };
  process.env.HUB_N8N_URL = config.baseUrl;
  for (const key of ['HUB_N8N_API_KEY', 'HUB_N8N_INSTANCE_ID', 'HUB_N8N_MCP_TOKEN']) delete process.env[key];
  const stop = startObserver({ directory, emit() {} });
  try {
    const call = role => n8nRoute({ directory, role, method: 'POST', path: '/api/n8n/workflows/workflow/executions/42/actions/review',
      body: { instanceId, commandId: retry.commandId, confirmed: true } });
    for (const role of ['reporter', 'runtime', 'provider:codex']) await assert.rejects(call(role), { status: 403 });
    assert.equal((await call('ui')).commandId, retry.commandId);
  } finally {
    await stop();
    for (const key of ['HUB_N8N_URL', 'HUB_N8N_API_KEY', 'HUB_N8N_INSTANCE_ID', 'HUB_N8N_MCP_TOKEN']) {
      if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key];
    }
  }
  const reopened = new CommandBook(directory);
  try {
    assert.equal(reopened.read(retry).status, 'needs_reconciliation');
    assert.deepEqual(reopened.unresolved(instanceId, 'workflow', '42'), []);
    assert.equal(reopened.reserve({ ...retry, commandId: randomUUID() }), null);
  } finally { reopened.close(); }
});

test('native modes follow the eligible trigger on each distinct workflow version', () => {
  const trigger = (name, kind, disabled = false) => ({ name, type: 'n8n-nodes-base.' + kind, disabled });
  const raw = { id: 'workflow', versionId: 'draft', activeVersionId: 'live', active: true, nodes: [trigger('Webhook', 'webhook')] };
  const live = { versionId: 'live', nodes: [trigger('Daily', 'scheduleTrigger'), trigger('Off', 'scheduleTrigger', true)] };
  assert.deepEqual(runTriggers(raw, workflow(raw, config), live), { manual: [], production: ['Daily'] });
  raw.nodes = [trigger('Test', 'manualTrigger')];
  assert.deepEqual(runTriggers(raw, workflow(raw, config), null), { manual: ['Test'], production: [] });
  raw.publicationStatus = { status: 'in_progress', liveVersionId: null, pendingVersionId: 'draft' };
  const value = workflow(raw, config);
  assert.equal(value.activeVersionId, null);
  assert.equal(value.active, false);
  assert.equal(value.publication, 'in_progress');
  assert.deepEqual(runTriggers(raw, value, live).production, []);
  raw.activeVersionId = 'draft';
  delete raw.publicationStatus;
  assert.deepEqual(runTriggers(raw, workflow(raw, config)), { manual: ['Test'], production: [] });
});

test('a rolling projection through the repeated wall-clock hour never adds a second daily run', () => {
  for (const [zone, expression, start, middle, end] of [
    ['America/New_York', '30 1 * * *', '2026-11-01T00:00Z', '2026-11-01T06:05Z', '2026-11-02T00:00Z'],
    ['Australia/Lord_Howe', '45 1 * * *', '2026-04-04T12:00Z', '2026-04-04T15:05Z', '2026-04-04T18:00Z'],
  ]) {
    const query = (a, b) => occurrences(cronFields(expression), zone, Date.parse(a), Date.parse(b), 10);
    assert.equal(query(start, end).length, 1);
    assert.deepEqual([...query(start, middle), ...query(middle, end)], query(start, end));
  }
});

test('unsupported time zones and invalid rules cannot silently become a different start time', () => {
  const schedule = (rule, timezone = 'Etc/UTC') => schedules({ settings: { timezone },
    nodes: [{ id: 'actual-id', name: 'Timer', type: 'n8n-nodes-base.scheduleTrigger', parameters: { rule: { interval: [rule] } } }],
  }, { versionId: 'published', active: true, timezoneFallback: 'America/New_York' });
  const project = (rule, zone) => upcoming(schedule(rule, zone), { id: 'flow' }, { stableJitter: true, from: 0, to: 86400000 });
  assert.equal(project({ field: 'days' }, 'Wrong/Timezone').reason, 'timezone');
  for (const rule of [{ field: 'seconds', secondsInterval: 60 }, { field: 'minutes', minutesInterval: 'unavailable' },
    { field: 'weeks', triggerAtDay: [8] }, { field: 'days', triggerAtHour: '={{ $json.hour }}' }]) {
    assert.equal(project(rule).state, 'unavailable');
  }
  assert.equal(project({ field: 'seconds', secondsInterval: 7 }).entries[0].start, '1970-01-01T00:00:07.000Z');
});

test('MCP discovery detects a repeated cursor early and accepts a valid multi-page list', async () => {
  let calls = 0;
  await assert.rejects(mcpTools(async () => { calls++; return { tools: [], nextCursor: 'again' }; }), { code: 'N8N_MCP' });
  assert.equal(calls, 2);
  const tools = await mcpTools(async (method, { cursor }) => {
    assert.equal(method, 'tools/list');
    return cursor ? { tools: [{ name: 'execute_workflow' }] } : { tools: [{ name: 'get_workflow_details' }], nextCursor: 'final' };
  });
  assert.deepEqual([...tools.keys()], ['get_workflow_details', 'execute_workflow']);
});

test('the inbox links each current blocker to its owner and keeps cached failures out of the badge', async () => {
  const { activityRows } = await import('../hub/ui/activity.mjs');
  const current = { id: 'flow', name: 'Dispatch', latestExecution: { id: '62', status: 'error', stoppedAt: '2026-12-11T12:00:00Z' },
    latestExecutionState: 'observed' };
  const inventory = { connection: { instanceId }, observationState: 'observed',
    workflows: [current, { ...current, id: 'hidden', latestExecutionState: 'partial' },
      { ...current, id: 'inactive', archived: true }],
    unresolved: [{ commandId: randomUUID(), workflowId: 'flow', sourceId: '50' }] };
  const attention = { items: [{ runId: 'run', id: 'i', worker: 'pause', status: 'waiting_input' }],
    requests: [{ id: 'draft', title: 'A draft', status: 'tested' }, { id: 'test', title: 'Another draft', status: 'testing' }] };
  const { decisions, count, workers, builds } = activityRows(inventory, attention);
  assert.equal(count, 4);
  assert.equal(decisions[0].href, '#automations?workflow=flow&instance=' + instanceId + '&execution=50');
  assert.equal(decisions[1].href, '#automations?workflow=flow&execution=62&instance=' + instanceId);
  assert.equal(decisions[2].href, '#automations?view=authoring&request=draft');
  assert.equal(workers[0].href, '#automations?view=workers&run=run&item=i');
  assert.equal(builds[0].href, '#automations?view=authoring&request=test');
  assert.equal(activityRows({ ...inventory, observationState:'offline' }, attention).count, 3);
  assert.equal(activityRows(inventory, { ...attention, nextCursor: 'another' }).count, '4+');
});

test('Studio activity stays compact, surfaces interrupted work, and refreshes on a saved change', async t => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { createAuthor, studioActivity } = await import('../hub/author/service.mjs');
  const directory = await scratch(t);
  const author = createAuthor();
  const id = randomUUID();
  const operationId = randomUUID();
  const saved = { id, request: 'Check the market at nine\nprivate fixture', createdAt: new Date().toISOString(),
    status: 'requested', operations: [{ id:operationId, state:'running', phase:'draft' }] };
  await mkdir(join(directory, 'author'), {mode: 0o700});
  await writeFile(join(directory,'author',id + '.json'), JSON.stringify(saved));
  const first = await studioActivity(directory);
  assert.equal(first.requests[0].status, 'building');
  assert.ok(!JSON.stringify(first).includes('private fixture'));
  assert.equal(await studioActivity(directory), first);
  const close = await author.startAuthor({directory, emit() {}});
  try {
    const after = await studioActivity(directory);
    assert.equal(after.requests[0].status, 'interrupted');
    assert.notEqual(after, first);
    assert.equal(after.requests[0].id, id);
  } finally { await close(); }
});
