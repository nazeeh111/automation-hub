import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createAuthor } from '../hub/author/service.mjs';
import { configuration as observerConfig } from '../hub/n8n/client.mjs';
import { projectStudioSource } from '../hub/studio/source-context.mjs';

const base = 'n8n-nodes-base.';
const types = ['manualTrigger', 'httpRequest', 'code'].map(type => base + type);
const markers = [
  'synthetic-source-864a', 'synthetic-node-7da4', 'synthetic-credential-1a4e',
  'synthetic-header-ac4e', 'synthetic-signature-f0b2', 'synthetic-payload-ef03',
  'synthetic-expression-d640', 'synthetic-code-4e93', 'synthetic-mapping-58bb',
  'synthetic-monitor-0d09', 'synthetic-workflow-id-8d29', 'synthetic-version-4dd7',
  'synthetic-pinned-448a', 'synthetic-type-90a1',
];
const [name, httpName, credential, header, signature, payload, expression, code, mapping, runId,
  workflowId, versionId, pinned, unknownType] = markers;
const source = {
  id: workflowId, versionId, name, active: false,
  nodes: [
    { id: 'one', name: 'Start', type: types[0], typeVersion: 1, parameters: {} },
    {
      id: 'two', name: httpName, type: types[1], typeVersion: 4.5,
      credentials: { httpHeaderAuth: { id: credential, name: credential } },
      parameters: {
        method: 'POST', authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth', sendHeaders: true,
        url: `https://private.example.invalid/resource?sig=${signature}`,
        headerParameters: { parameters: [{ name: 'Authorization', value: `Bearer ${header}` }] },
        bodyParameters: { parameters: [{ name: mapping, value: { nested: [payload, `={{ "${expression}" }}`] } }] },
        contentType: `={{ "${expression}" }}`,
      },
    },
    {
      id: 'three', name: 'Transform', type: types[2], typeVersion: 2,
      parameters: { language: 'javaScript', jsCode: `return [{json: { sample: '${code}' }}];` },
    },
    { id: 'four', name: 'Unknown', type: unknownType, typeVersion: 1, parameters: { mode: payload } },
  ],
  connections: {
    Start: { main: [[{ node: httpName, type: 'main', index: 0 }]] },
    [httpName]: { main: [[], [{ node: 'Transform', type: 'main', index: 0 }]] },
    Transform: { [mapping]: [[{ node: 'Unknown', type: mapping, index: 0 }]] },
  },
  settings: { executionOrder: 'v1', timezone: 'UTC', [mapping]: payload },
  pinData: { Start: [{ json: { example: pinned } }] },
};
const request = 'Use a manual trigger and emit the public-safe fixture sample.';
const criteria = ['The fixture emits ready as true.'];

function assertSafe(value) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  for (const marker of markers) assert(!serialized.includes(marker), `Imported marker reached the model: ${marker}`);
  assert(!serialized.includes('private.example.invalid'));
}

test('observed configuration is projected by exact typed choices and never changed in place', () => {
  const before = structuredClone(source);
  const model = projectStudioSource(source, {
    health: 'failing', drifted: false, failure: { node: httpName, executionId: runId, error: payload },
    executions: [{ id: runId, message: code }],
  }, types);
  assertSafe(model);
  assert.deepEqual(model.currentWorkflow.nodes[1], {
    name: 'Node 2', type: types[1], typeVersion: 4.5,
    parameters: { method: 'POST', authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth', sendHeaders: true },
  });
  assert.deepEqual(model.currentWorkflow.connections, [
    { from: 'Node 1', to: 'Node 2', output: 0, input: 0 },
    { from: 'Node 2', to: 'Node 3', output: 1, input: 0 },
  ]);
  assert.deepEqual(model.currentWorkflow.settings, { executionOrder: 'v1', timezone: 'UTC' });
  assert.deepEqual(model.monitorEvidence, { health: 'failing', drifted: false, failure: { node: 'Node 2' } });
  assert.deepEqual(model.sourceReview, {
    nodes: [
      { node: 'Node 2', fields: ['parameters', 'credential references'] },
      { node: 'Node 3', fields: ['parameters'] },
      { node: 'Node 4', fields: ['node type', 'parameters'] },
    ],
    workflow: ['workflow settings', 'some nodes or connections', 'pinned data'],
  });
  assert.deepEqual(source, before);
});

test('observed revision sends only the projection to a local model receiver and keeps private before-values in its diff', {
  skip: process.env.HUB_STUDIO_CONTEXT_PROOF !== '1' && 'Set HUB_STUDIO_CONTEXT_PROOF=1 for native schema and compile verification',
  timeout: 120_000,
}, async t => {
  const root = resolve('.data', 'studio-proof');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'model-context-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const receiver = join(directory, 'model-receiver.cjs');
  await writeFile(receiver, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const parent = path.dirname(__filename);
fs.writeFileSync(path.join(parent, 'prompt.txt'), fs.readFileSync(0), { mode: 0o600 });
fs.copyFileSync(path.join(parent, 'proposal.json'), args[args.indexOf('--output-last-message') + 1]);
`, { mode: 0o700 });
  const origin = 'http://127.0.0.1:15972';
  const env = {
    HUB_N8N_URL: origin, HUB_N8N_API_KEY: 'synthetic-observation-key', HUB_N8N_INSTANCE_ID: 'context-proof',
    HUB_AUTHOR_N8N_URL: origin, HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-author-context-proof',
    HUB_AUTHOR_N8N_API_KEY: 'synthetic-author-key', HUB_AUTHOR_CODEX_BIN: receiver,
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const proposal = {
    summary: 'Emit a fixture sample',
    unsupported: null,
    sdkCode: `import { workflow, trigger, node } from '@n8n/workflow-sdk';
const start = trigger({ type: 'n8n-nodes-base.manualTrigger', version: 1, config: { name: 'Start' } });
const sample = node({ type: 'n8n-nodes-base.set', version: 3.5, config: {
  name: 'Sample', parameters: { mode: 'raw', jsonOutput: '{"ready":true}', options: {} },
} });
export default workflow('context_sample', 'Context sample').add(start).to(sample);`,
    fixturePlanJson: JSON.stringify({
      cases: [{ name: 'Fixture', input: [{ example: true }], http: [], stubs: [] }],
      checks: [{ criterion: 1, case: 'Fixture', node: 'Sample', field: ['ready'], item: 0, output: 0, expected: true }],
    }),
  };
  await writeFile(join(directory, 'proposal.json'), JSON.stringify(proposal), { mode: 0o600 });
  const before = structuredClone(source);
  const { authorRoute } = createAuthor(undefined, async () => ({
    identity: 'synthetic-observed-engine',
    get: async id => { assert.equal(id, source.id); return source; },
  }));
  const call = (method, suffix, body) => authorRoute({
    method, path: `/api/author${suffix}`, body, directory, role: 'ui', query: new URLSearchParams(),
  });
  const saved = await call('POST', '', {
    request, criteria, workflowId,
    observedWorkflow: { instanceId: observerConfig(process.env).instanceId, versionId },
  });
  const drafted = await call('POST', `/${saved.id}/draft`);
  const prompt = await readFile(join(directory, 'prompt.txt'), 'utf8');
  assertSafe(prompt);
  const context = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
  assert.equal(context.request, request);
  assert.deepEqual(context.criteria, criteria);
  assert.equal(context.currentWorkflow.nodes[1].parameters.method, 'POST');
  assert.deepEqual(context.currentWorkflow.connections[1], { from: 'Node 2', to: 'Node 3', output: 1, input: 0 });
  assert(context.schemas[types[1]]);
  assert.deepEqual(drafted.draft.sourceReview, context.currentWorkflow.withheld);
  assert.match(JSON.stringify(drafted.diff.removed), new RegExp(signature));
  assert.match(JSON.stringify(drafted.diff.removed), new RegExp(header));
  assert.match(JSON.stringify(drafted.diff.removed), new RegExp(expression));
  assert.deepEqual(source, before);
  assert.equal((await call('GET', `/${saved.id}`)).sourceEditorUrl, `${origin}/workflow/${workflowId}`);

  await writeFile(join(directory, 'proposal.json'), JSON.stringify({ unsupported: 'I need the intended mapping behavior.' }));
  await assert.rejects(call('POST', `/${saved.id}/draft`), {
    code: 'unsupported_request', message: /withheld from Codex.*native n8n editor/,
  });
  assertSafe(await readFile(join(directory, 'prompt.txt'), 'utf8'));
  assert.equal((await call('GET', `/${saved.id}`)).draft.revision, drafted.draft.revision);
});
