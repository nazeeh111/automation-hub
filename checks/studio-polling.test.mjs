import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { localDockerSocket, verifiedImage } from '../hub/author/n8n.mjs';
import { authorRoute, startAuthor } from '../hub/author/service.mjs';
import { startHub } from '../hub/service.mjs';
import { testStudioDraft } from '../hub/studio/service.mjs';
import { guardStudioContainers } from './author-docker.mjs';

const waitParameters = { resume: 'timeInterval', amount: 1, unit: 'seconds' };
const pollNames = ['Poll 1', 'Poll 2', 'Poll 3'];
const criteria = [
  'Complete after pending, pending, complete; submit once and make exactly three polls.',
  'Stop on terminal failure without another poll.',
  'Report exhaustion after three pending replies.',
];

function pollingProposal(origin, cases, checks, firstWait = waitParameters) {
  const sdkCode = `import { workflow, trigger, node, expr, ifElse } from '@n8n/workflow-sdk';
const start = trigger({ type: 'n8n-nodes-base.manualTrigger', version: 1, config: {
  name: 'Start', parameters: {},
} });
const submit = node({ type: 'n8n-nodes-base.httpRequest', version: 4.5, config: {
  name: 'Submit job', parameters: {
    method: 'POST', url: '${origin}/jobs', sendBody: true, specifyBody: 'json',
    jsonBody: expr('={{ JSON.stringify({ document: $("Start").item.json.document }) }}'), options: {},
  },
} });
${pollNames.map((name, index) => `
const poll${index + 1} = node({ type: 'n8n-nodes-base.httpRequest', version: 4.5, config: {
  name: '${name}', parameters: {
    method: 'GET', url: '${origin}/jobs/status', sendQuery: true,
    queryParameters: { parameters: [{ name: 'jobId', value: expr('={{ $("Submit job").item.json.jobId }}') }] },
    options: {},
  },
} });
const pending${index + 1} = ifElse({ version: 2.3, config: {
  name: 'Pending ${index + 1}', parameters: { conditions: {
    combinator: 'and', options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
    conditions: [{ leftValue: expr('={{ $("${name}").item.json.state }}'), rightValue: 'pending',
      operator: { type: 'string', operation: 'equals' } }],
  } },
} });
const terminal${index + 1} = node({ type: 'n8n-nodes-base.noOp', version: 1, config: {
  name: 'Terminal ${index + 1}', parameters: {},
} });`).join('')}
const wait1 = node({ type: 'n8n-nodes-base.wait', version: 1.1, config: {
  name: 'Wait 1', parameters: ${JSON.stringify(firstWait)},
} });
const wait2 = node({ type: 'n8n-nodes-base.wait', version: 1.1, config: {
  name: 'Wait 2', parameters: { resume: 'timeInterval', amount: 2, unit: 'seconds' },
} });
const exhausted = node({ type: 'n8n-nodes-base.set', version: 3.5, config: {
  name: 'Exhausted', parameters: { mode: 'raw', jsonOutput: '{"state":"exhausted"}', options: {} },
} });
export default workflow('studio_polling_proof', 'Poll test job at most three times')
  .add(start).to(submit).to(poll1).to(pending1
    .onTrue(wait1.to(poll2.to(pending2
      .onTrue(wait2.to(poll3.to(pending3.onTrue(exhausted).onFalse(terminal3))))
      .onFalse(terminal2))))
    .onFalse(terminal1));`;
  return { summary: 'Submit one job and poll it up to three times.', unsupported: null, sdkCode,
    fixturePlanJson: JSON.stringify({ cases, checks }) };
}

function fixture(name, jobId, states) {
  return {
    name, input: [{ document: name }], stubs: [], httpOrder: ['Submit job', ...pollNames.slice(0, states.length)],
    http: [
      { node: 'Submit job', method: 'POST', status: 202, response: { jobId },
        request: { body: { document: name }, query: '' } },
      ...pollNames.map((node, index) => states[index] ? {
        node, method: 'GET', requests: [{ body: '', query: `?jobId=${jobId}` }],
        responses: [{ status: 200, response: { state: states[index] } }],
      } : { node, method: 'GET', status: 200, response: { state: 'unexpected' }, requests: [] }),
    ],
  };
}

test('public Studio API tests the exact bounded native polling revision', {
  skip: process.env.HUB_STUDIO_PROOF !== '1' && 'Set HUB_STUDIO_PROOF=1 to run against the pinned Docker image',
  timeout: 300_000,
}, async t => {
  const root = resolve('.data', 'studio-proof');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'polling-'));
  const previous = { ...process.env };
  let hits = 0;
  let hub;
  const hostService = createServer((_request, response) => { hits++; response.writeHead(500).end(); });
  t.after(async () => {
    await hub?.close();
    for (const key of ['PATH', 'HUB_AUTHOR_CODEX_BIN', 'HUB_AUTHOR_N8N_URL', 'HUB_AUTHOR_N8N_CONTAINER', 'HUB_AUTHOR_N8N_API_KEY']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await new Promise(resolve => hostService.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  for (const key of ['HUB_AUTHOR_N8N_URL', 'HUB_AUTHOR_N8N_CONTAINER', 'HUB_AUTHOR_N8N_API_KEY']) delete process.env[key];
  const containers = await guardStudioContainers(directory, randomUUID(), await localDockerSocket());
  await new Promise((resolve, reject) => hostService.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${hostService.address().port}`;
  hub = await startHub({ directory, port: 0, modules: { author: { authorRoute, startAuthor } } });
  const token = (await readFile(join(directory, 'ui.token'), 'utf8')).trim();
  const binary = join(directory, 'codex-fixture.cjs');
  process.env.HUB_AUTHOR_CODEX_BIN = binary;

  async function api(path, body, status = 200) {
    const response = await fetch(`${hub.origin}/api/author${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  async function draft(proposal, status = 200) {
    await writeFile(binary, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
const context = JSON.parse(prompt.slice(prompt.lastIndexOf('\\n') + 1));
assert.match(prompt, /unroll the attempts/);
assert.match(context.schemas['n8n-nodes-base.wait'], /timeInterval/);
fs.writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], ${JSON.stringify(JSON.stringify(proposal))});
`, { mode: 0o700 });
    const request = await api('', { request: `Submit a job to ${origin} and poll at most three times.`, criteria });
    return api(`/${request.id}/draft`, {}, status);
  }

  const complete = fixture('Complete', 'complete-1', ['pending', 'pending', 'complete']);
  const failure = fixture('Failure', 'failed-2', ['pending', 'failed']);
  const exhaustion = fixture('Exhaustion', 'exhausted-3', ['pending', 'pending', 'pending']);
  const check = (criterion, caseName, node, expected) => ({
    criterion, case: caseName, node, field: ['state'], expected, item: 0, output: 0, invocation: 0,
  });
  const checks = [
    check(1, 'Complete', 'Poll 1', 'pending'),
    check(1, 'Complete', 'Wait 1', 'pending'),
    check(1, 'Complete', 'Poll 2', 'pending'),
    check(1, 'Complete', 'Wait 2', 'pending'),
    check(1, 'Complete', 'Terminal 3', 'complete'),
    check(2, 'Failure', 'Terminal 2', 'failed'),
    check(3, 'Exhaustion', 'Exhausted', 'exhausted'),
  ];
  const reviewed = await draft(pollingProposal(origin, [complete, failure, exhaustion], checks));
  assert.equal(reviewed.draft.validation.engineVersion, verifiedImage.split(':')[1].split('@')[0]);
  assert.deepEqual(reviewed.draft.boundaries.waits, [{ node: 'Wait 1', seconds: 1 }, { node: 'Wait 2', seconds: 2 }]);
  assert.equal(reviewed.draft.workflow.nodes.find(node => node.name === 'Poll 1').parameters.url, `${origin}/jobs/status`);
  await api(`/${reviewed.id}/test`, { revision: 'stale' }, 409);
  const { test: evidence, status } = await api(`/${reviewed.id}/test`, { revision: reviewed.draft.revision });
  assert.equal(status, 'tested', JSON.stringify(evidence));
  assert.equal(evidence.revision, reviewed.draft.revision);
  const owned = await containers();
  assert.equal(new Set(evidence.cases.map(entry => entry.instanceId)).size, 3);
  for (const [index, entry] of evidence.cases.entries()) {
    assert(entry.executionId && owned.has(entry.instanceId), 'Each case ran in a fresh proof-owned n8n container.');
    assert.equal(entry.invocationsMatched, true);
    assert.equal(entry.requestsMatched, true);
    assert.equal(entry.waitsMatched, true);
    const fixtureCase = [complete, failure, exhaustion][index];
    assert.deepEqual(entry.requests, fixtureCase.httpOrder.map(node => {
      const route = fixtureCase.http.find(route => route.node === node);
      return { node, method: route.method, ...(route.request ?? route.requests[0]) };
    }));
    assert.deepEqual(entry.waits.map(wait => wait.seconds), index === 1 ? [1] : [1, 2]);
    for (const wait of entry.waits) assert(wait.elapsedMs >= wait.seconds * 1000 && wait.elapsedMs < 5000);
    t.diagnostic(`${entry.name}: ${entry.requests.length} requests, native Wait ms [${entry.waits.map(wait => wait.elapsedMs)}]`);
  }
  assert.deepEqual(evidence.checks.map(({ actual, invocation, passed }) => [actual, invocation, passed]),
    checks.map(({ expected }) => [expected, 0, true]));
  if (process.env.HUB_STUDIO_PROOF_BROWSER === '1') {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${hub.origin}/#session=${token}`);
      await page.goto(`${hub.origin}/#automations?view=authoring&request=${reviewed.id}`);
      const rendered = page.getByRole('region', { name: 'Draft and test evidence' });
      await rendered.getByText('Isolated run passed', { exact: true }).waitFor();
      await rendered.getByText(/Wait 1: \d+ ms · Wait 2: \d+ ms/).first().waitFor();
      await rendered.getByText('Review fixture inputs', { exact: true }).click();
      await rendered.getByText(/"httpOrder":/).first().waitFor();
    } finally {
      await browser.close();
    }
  }

  const wrongOrder = { ...complete, httpOrder: ['Submit job', 'Poll 2', 'Poll 1', 'Poll 3'] };
  const negative = await draft(pollingProposal(origin, [wrongOrder], checks.filter(entry => entry.case === 'Complete')));
  const rejected = await api(`/${negative.id}/test`, { revision: negative.draft.revision });
  assert.equal(rejected.status, 'test_failed');
  assert.equal(rejected.test.cases[0].completed, true);
  assert.equal(rejected.test.cases[0].invocationsMatched, true);
  assert.equal(rejected.test.cases[0].requestsMatched, false);
  assert.match(rejected.test.diagnostic, /expected node order/);

  for (const disallowed of [
    { resume: 'webhook', httpMethod: 'GET', responseMode: 'onReceived' },
    { ...waitParameters, amount: 65 },
  ]) {
    const result = await draft(pollingProposal(origin, [complete], checks.filter(entry => entry.case === 'Complete'), disallowed), 422);
    assert.equal(result.code, 'invalid_studio_plan', JSON.stringify(result));
    assert.match(result.error, /literal interval/);
  }
  assert.equal(hits, 0, 'Native fixture runs must never call the reviewed host URL.');
});

function sequenceDraft() {
  const edge = node => ({ node, index: 0, type: 'main' });
  const name = 'Changing provider response';
  return {
    workflow: {
      name: 'Observe distinct fixture responses for a reused HTTP node',
      nodes: [
        { id: 'start', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
        ...['First', 'Second'].map((name, index) => ({
          id: name, name, type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [100, index * 100], parameters: {},
        })),
        { id: 'poll', name: 'Poll', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.5, position: [200, 0],
          parameters: { method: 'GET', url: 'https://example.invalid/status', options: {} } },
      ],
      connections: {
        Start: { main: [[edge('First'), edge('Second')]] },
        First: { main: [[edge('Poll')]] },
        Second: { main: [[edge('Poll')]] },
      },
      settings: { timezone: 'UTC', executionOrder: 'v1' },
    },
    cases: [{ name, input: [{}], stubs: [], httpOrder: ['Poll', 'Poll'], http: [{
      node: 'Poll', method: 'GET', requests: [{ body: '', query: '' }, { body: '', query: '' }],
      responses: [{ status: 200, response: { state: 'pending' } }, { status: 200, response: { state: 'complete' } }],
    }] }],
    checks: ['pending', 'complete'].map((expected, invocation) => ({
      criterion: 1, case: name, node: 'Poll', field: ['state'], invocation, expected, item: 0, output: 0,
    })),
    untestedCriteria: [],
  };
}

test('Studio serves changing replies in arrival order and fails closed on extra calls', {
  skip: process.env.HUB_STUDIO_PROOF !== '1' && 'Set HUB_STUDIO_PROOF=1 to run against the pinned Docker image',
  timeout: 120_000,
}, async () => {
  const draft = sequenceDraft();
  const result = await testStudioDraft(draft);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.deepEqual(result.checks.map(({ invocation, actual }) => [invocation, actual]), [[0, 'pending'], [1, 'complete']]);
  draft.cases[0].httpOrder.pop();
  draft.cases[0].http[0].requests.pop();
  draft.cases[0].http[0].responses.pop();
  const wrongCount = await testStudioDraft(draft);
  assert.equal(wrongCount.passed, false);
  assert.equal(wrongCount.cases[0].requestsMatched, false);
  assert.equal(wrongCount.cases[0].requests.length, 2);
  assert.match(wrongCount.diagnostic, /HTTP response sequence was exhausted/);
});

test('Studio still rejects arbitrary cycles', async () => {
  const draft = sequenceDraft();
  draft.workflow.connections.Poll = { main: [[{ node: 'First', index: 0, type: 'main' }]] };
  await assert.rejects(testStudioDraft(draft), { code: 'invalid_studio_plan', message: /must not contain a cycle/ });
});
