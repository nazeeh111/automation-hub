import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestMismatch } from '../hub/studio/http.mjs';
import { testStudioDraft } from '../hub/studio/service.mjs';

const httpNode = 'Send POST';
const matching = { body: { id: 'expected' }, query: '' };
const different = { body: { id: 'different' }, query: '' };
const route = { node: httpNode, method: 'POST', status: 200, response: { ok: true } };
const proof = {
  skip: process.env.HUB_STUDIO_PROOF !== '1' && 'Set HUB_STUDIO_PROOF=1 to run against the pinned Docker image',
  timeout: 180_000,
};

function draft(input, expectation) {
  const name = 'Observe outgoing POST';
  const link = node => ({ node, type: 'main', index: 0 });
  return {
    workflow: {
      name,
      nodes: [
        { id: 'start', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
        { id: 'proof', name: 'Observe input', type: 'n8n-nodes-base.set', typeVersion: 3.5, position: [200, 0],
          parameters: { mode: 'raw', jsonOutput: '{"accepted":true}', options: {} } },
        { id: 'condition', name: 'Should write', type: 'n8n-nodes-base.if', typeVersion: 2.2, position: [200, 200],
          parameters: {
            conditions: {
              options: { caseSensitive: true, typeValidation: 'strict', version: 2 },
              conditions: [{ id: 'send', leftValue: '={{ $json.send }}', rightValue: true,
                operator: { type: 'boolean', operation: 'true', singleValue: true } }],
              combinator: 'and',
            },
            options: {},
          } },
        { id: 'http', name: httpNode, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.5, position: [400, 200],
          parameters: {
            method: 'POST', url: 'https://fixture.invalid/write', authentication: 'none', sendBody: true, specifyBody: 'json',
            jsonBody: '={{ JSON.stringify({ id: $json.id }) }}', options: {},
          } },
      ],
      connections: {
        Start: { main: [[link('Observe input'), link('Should write')]] },
        'Should write': { main: [[link(httpNode)], []] },
      },
      settings: { timezone: 'UTC' },
    },
    cases: [{ name, input, http: [{ ...route, ...expectation }], stubs: [] }],
    checks: [{ criterion: 1, case: name, node: 'Observe input', field: ['accepted'], item: 0, output: 0, expected: true }],
    untestedCriteria: [],
  };
}

test('Studio verifies exactly one matching native POST', proof, async () => {
  const input = [{ ...matching.body, send: true }];
  const expected = { ...matching, query: '?source=studio' };
  const plan = draft(input, { request: expected });
  const post = plan.workflow.nodes.find(node => node.name === httpNode);
  post.parameters.sendQuery = true;
  post.parameters.queryParameters = { parameters: [{ name: 'source', value: 'studio' }] };
  const result = await testStudioDraft(plan);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.deepEqual(result.cases[0].requests, [{ node: httpNode, method: 'POST', ...expected }]);
});

test('Studio preserves embedded URL queries and rejects an expectation that omits them', proof, async () => {
  const marker = 'private-url-fixture-marker';
  const plan = draft([{ ...matching.body, send: true }], { request: matching });
  const post = plan.workflow.nodes.find(node => node.name === httpNode);
  post.parameters.url += `?embedded=${marker}`;
  const result = await testStudioDraft(plan);
  assert.equal(result.cases[0].completed, true, result.diagnostic);
  assert.equal(result.passed, false);
  assert.match(result.diagnostic, /did not match the expected body or query/);
  assert.deepEqual(result.cases[0].requests, [{ node: httpNode, method: 'POST', body: matching.body, queryRedacted: true }]);
  assert.equal(JSON.stringify(result).includes(marker), false);
});

test('Studio verifies embedded URL queries together with configured query parameters', proof, async () => {
  const expected = { ...matching, query: '?embedded=a%2Bb&source=studio' };
  const plan = draft([{ ...matching.body, send: true }], { request: expected });
  const post = plan.workflow.nodes.find(node => node.name === httpNode);
  post.parameters.url += '?embedded=a%2Bb#fragment';
  post.parameters.sendQuery = true;
  post.parameters.queryParameters = { parameters: [{ name: 'source', value: 'studio' }] };
  const result = await testStudioDraft(plan);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.cases[0].requests[0].queryRedacted, true);
});

test('Studio withholds HTTP evidence for an expression-driven URL', proof, async () => {
  const plan = draft([{ ...matching.body, send: true }], { request: matching });
  const post = plan.workflow.nodes.find(node => node.name === httpNode);
  post.parameters.url = '={{ "https://fixture.invalid/write?embedded=" + $json.id }}';
  const result = await testStudioDraft(plan);
  assert.equal(result.passed, false);
  assert.deepEqual(result.cases, []);
  assert.match(result.diagnostic, /needs a static HTTP\(S\) URL/);
});

test('Studio rejects duplicate native POSTs unless the complete sequence is expected', proof, async () => {
  const input = [{ ...matching.body, send: true }, { ...matching.body, send: true }];
  const extra = await testStudioDraft(draft(input, { request: matching }));
  assert.equal(extra.cases[0].completed, true, JSON.stringify(extra));
  assert.equal(extra.checks[0].actual, true);
  assert.equal(extra.passed, false);
  assert.match(extra.diagnostic, /expected 1 .*received 2/);
  const explicit = await testStudioDraft(draft(input, { requests: [matching, matching] }));
  assert.equal(explicit.passed, true, JSON.stringify(explicit));
  assert.deepEqual(explicit.cases[0].requests, extra.cases[0].requests);
});

test('Studio rejects a mismatched POST even alongside a matching POST', proof, async () => {
  const inputs = [{ ...matching.body, send: true }, { ...different.body, send: true }];
  const extra = await testStudioDraft(draft(inputs, { request: matching }));
  assert.equal(extra.cases[0].completed, true, JSON.stringify(extra));
  assert.equal(extra.passed, false);
  assert.deepEqual(extra.cases[0].requests.map(receipt => receipt.body.id).sort(), ['different', 'expected']);
  const mismatch = await testStudioDraft(draft(inputs.slice(1), { request: matching }));
  assert.equal(mismatch.cases[0].completed, true, JSON.stringify(mismatch));
  assert.equal(mismatch.passed, false);
  assert.match(mismatch.diagnostic, /did not match the expected body or query/);
});

test('Studio can explicitly verify zero native POSTs', proof, async () => {
  const skipped = await testStudioDraft(draft([{ ...matching.body, send: false }], { requests: [] }));
  assert.equal(skipped.passed, true, JSON.stringify(skipped));
  assert.deepEqual(skipped.cases[0].requests, []);
  const unexpected = await testStudioDraft(draft([{ ...matching.body, send: true }], { requests: [] }));
  assert.equal(unexpected.cases[0].completed, true, JSON.stringify(unexpected));
  assert.equal(unexpected.passed, false);
  assert.match(unexpected.diagnostic, /expected 0 .*received 1/);
});

test('Studio fails if extra native POSTs exceed the capture limit even when n8n succeeds', proof, async () => {
  const plan = draft(Array.from({ length: 25 }, () => ({ ...matching.body, send: true })),
    { requests: Array(25).fill(matching) });
  const post = plan.workflow.nodes.find(node => node.name === httpNode);
  post.parameters.options.response = { response: { neverError: true, responseFormat: 'text' } };
  const second = 'Send second POST';
  plan.workflow.nodes.push({ ...post, id: 'other-http', name: second, position: [400, 400] });
  plan.workflow.connections['Should write'].main[0].push({ node: second, type: 'main', index: 0 });
  plan.cases[0].http.push({ ...route, node: second, requests: Array(15).fill(matching) });
  const result = await testStudioDraft(plan);
  assert.equal(result.cases[0].completed, true, JSON.stringify(result));
  assert.equal(result.cases[0].requests.length, 40);
  assert.equal(result.passed, false);
  assert.match(result.diagnostic, /transcript exceeded its limit/);
});

test('Studio withholds HTTP request evidence for enabled pagination', proof, async () => {
  const plan = draft([{ ...matching.body, send: true }], { request: matching });
  const post = plan.workflow.nodes.find(node => node.name === httpNode);
  post.parameters.options.pagination = { pagination: {
    paginationMode: 'responseContainsNextURL', nextURL: '={{ $response.body.next }}',
  } };
  const result = await testStudioDraft(plan);
  assert.equal(result.passed, false);
  assert.deepEqual(result.cases, []);
  assert.match(result.diagnostic, /cannot verify HTTP requests with pagination enabled/);
});

test('Studio HTTP evidence fails closed for rejected, incomplete, out-of-order, and unexpected traffic', () => {
  const first = { node: httpNode, method: 'POST', ...matching };
  const second = { node: httpNode, method: 'POST', ...different };
  const fixtures = [{ ...route, requests: [matching, different] }];
  const check = (requests, requestCaptureError = null) => requestMismatch(fixtures, { requests, requestCaptureError });
  assert.equal(check([first, second]), null);
  assert.match(check([second, first]), /request 1/);
  assert.match(check([first, { ...second, query: '?extra=1' }]), /request 2/);
  assert.match(check([{ node: httpNode, method: 'POST' }, second]), /incomplete/);
  assert.match(check([first, second, { ...first, node: 'other' }]), /unexpected/);
  assert.match(check([first, second, { ...first, method: 'GET' }]), /unexpected/);
  assert.match(check([first, second], 'The isolated HTTP request transcript exceeded its limit.'), /exceeded its limit/);
  assert.match(requestMismatch([route], { requestCaptureError: null, requests: [first, second] }), /expected 1/);
  assert.match(requestMismatch([route], { requestCaptureError: null, requests: [] }), /expected 1/);
});
