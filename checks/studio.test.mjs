import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createStudioDraft, studioCapabilities, testStudioDraft } from '../hub/studio/service.mjs';

const studioProof = process.env.HUB_STUDIO_PROOF === '1';
const realCodex = process.env.HUB_STUDIO_PROOF_CODEX === '1';

test('Studio drafts and tests a native HTTP workflow against isolated fixture cases', {
  skip: !studioProof && 'Set HUB_STUDIO_PROOF=1 to run against the pinned Docker image',
  timeout: 300_000,
}, async t => {
  const capabilities = await studioCapabilities();
  assert.equal(capabilities.configured, true, capabilities.reason);
  assert(capabilities.nodeTypes.includes('n8n-nodes-base.httpRequest'));
  assert(capabilities.nodeTypes.includes('n8n-nodes-base.if'));
  const root = resolve('.data', 'studio-proof');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'test-'));
  const previous = process.env.HUB_AUTHOR_CODEX_BIN;
  let liveHits = 0;
  const hostService = createServer((request, response) => {
    liveHits++;
    response.writeHead(500).end();
  });
  await new Promise(resolve => hostService.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (previous === undefined) delete process.env.HUB_AUTHOR_CODEX_BIN;
    else process.env.HUB_AUTHOR_CODEX_BIN = previous;
    await new Promise(resolve => hostService.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${hostService.address().port}/shipping/quote`;
  const sdkCode = `import { workflow, trigger, node, expr } from '@n8n/workflow-sdk';
const start = trigger({ type: 'n8n-nodes-base.webhook', version: 2.1, config: {
  name: 'Start', parameters: { httpMethod: 'POST', path: 'shipping-quote-test', responseMode: 'lastNode' },
} });
const quote = node({ type: 'n8n-nodes-base.httpRequest', version: 4.5, config: {
  name: 'Fetch shipping quote', parameters: {
    method: 'POST', url: '${url}', authentication: 'none', sendBody: true, specifyBody: 'json',
    jsonBody: expr('={{ JSON.stringify({ postalCode: $json.body.postalCode }) }}'), options: {},
  },
} });
const total = node({ type: 'n8n-nodes-base.set', version: 3.5, config: {
  name: 'Calculate total', parameters: {
    mode: 'raw', jsonOutput: expr('={{ JSON.stringify({ total: $json.shipping + $("Start").first().json.body.subtotal }) }}'), options: {},
  },
} });
export default workflow('hub_shipping_studio', 'Calculate shipping total').add(start).to(quote).to(total);`;
  const examples = [
    { name: 'Domestic', postalCode: '10001', subtotal: 17, shipping: 3, total: 20 },
    { name: 'International', postalCode: 'SW1A', subtotal: 35, shipping: 11, total: 46 },
  ];
  const fixturePlan = {
    cases: examples.map(({ name, postalCode, subtotal, shipping }) => ({
      name, input: [{ body: { postalCode, subtotal } }], stubs: [],
      http: [{
        node: 'Fetch shipping quote', method: 'POST', status: 200, response: { shipping },
        request: { body: { postalCode }, query: '' },
      }],
    })),
    checks: examples.map(({ name, total }, index) => ({
      case: name, criterion: index + 1, node: 'Calculate total', field: ['total'], item: 0, output: 0, expected: total,
    })),
  };
  const proposal = {
    summary: 'Request a shipping quote and add the shipping cost to the supplied subtotal.',
    unsupported: null, sdkCode, fixturePlanJson: JSON.stringify(fixturePlan),
  };
  async function installCodexFixture(response) {
    const binary = join(directory, 'codex-proof-fixture.cjs');
    await writeFile(binary, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
assert(args.includes('--ephemeral') && args.includes('--ignore-user-config') && args.includes('read-only'));
assert.equal(process.env.HUB_AUTHOR_N8N_API_KEY, undefined);
const prompt = fs.readFileSync(0, 'utf8');
const context = JSON.parse(prompt.slice(prompt.lastIndexOf('\\n') + 1));
assert(context.reference.includes('workflow('));
assert(context.schemas['n8n-nodes-base.httpRequest'].includes('jsonBody'));
assert(context.schemas['n8n-nodes-base.set'].includes('jsonOutput'));
fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], ${JSON.stringify(JSON.stringify(response))});
`, { mode: 0o700 });
    process.env.HUB_AUTHOR_CODEX_BIN = binary;
  }
  if (!realCodex) await installCodexFixture(proposal);
  const input = {
    directory,
    request: `Create a webhook shipping quote workflow. The POST input body contains postalCode and subtotal.
POST JSON {postalCode} to ${url}, receiving JSON {shipping: number}. Return total = subtotal + shipping
via the last node. Give both cases an outgoing HTTP request assertion. This address is a draft target;
never actually call it.`,
    criteria: [
      'For postalCode 10001 and subtotal 17, a fixture quote of shipping 3 yields total 20.',
      'For postalCode SW1A and subtotal 35, a fixture quote of shipping 11 yields total 46.',
    ],
  };
  const draft = await createStudioDraft(input);
  assert.equal(draft.validation.engineVersion, capabilities.engineVersion);
  assert(draft.workflow.nodes.some(node => node.type === 'n8n-nodes-base.httpRequest' && node.parameters.url === url));
  assert.equal(draft.untestedCriteria.length, 0);
  const execution = await testStudioDraft(draft);
  assert.equal(execution.passed, true, JSON.stringify(execution));
  assert(execution.executionId);
  assert.match(execution.instanceId, /^[a-f0-9]{64}$/);
  assert.equal(new Set(execution.cases.map(fixture => fixture.instanceId)).size, execution.cases.length);
  assert.deepEqual(execution.checks.map(check => check.actual).sort(), [20, 46]);
  assert.equal(execution.cases.flatMap(fixture => fixture.requests).length, 2);
  assert.equal(liveHits, 0);
  if (!realCodex) {
    const negative = structuredClone(draft);
    negative.cases[0].http[0].response.shipping = 999;
    const failing = await testStudioDraft(negative);
    assert.equal(failing.passed, false);
    assert.equal(failing.checks[0].actual, 1016);
    assert.equal(failing.checks[1].passed, true);
    assert.equal(liveHits, 0);
    await installCodexFixture({ ...proposal, sdkCode: sdkCode.replace('version: 4.5', 'version: 999') });
    await assert.rejects(createStudioDraft(input), { code: 'native_validation_failed' });
    const code = sdkCode.replace(`type: 'n8n-nodes-base.set', version: 3.5`, `type: 'n8n-nodes-base.code', version: 2`)
      .replace(/mode: 'raw', jsonOutput: .*options: \{\},/u, `language: 'javaScript', jsCode: 'return $input.all();',`);
    await installCodexFixture({
      ...proposal, sdkCode: code, fixturePlanJson: JSON.stringify({ ...fixturePlan, checks: [] }),
    });
    const reviewOnly = await createStudioDraft(input);
    assert.deepEqual(reviewOnly.boundaries.untestable, [{ node: 'Calculate total', type: 'n8n-nodes-base.code' }]);
    const blocked = await testStudioDraft(reviewOnly);
    assert.equal(blocked.passed, false);
    assert.equal(blocked.executionId, null);
    assert.match(blocked.diagnostic, /No test authority/);
  }
});
