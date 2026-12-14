import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testStudioDraft } from '../hub/studio/service.mjs';

const proof = {
  skip: process.env.HUB_STUDIO_PROOF !== '1' && 'Set HUB_STUDIO_PROOF=1 to run against the pinned Docker image',
  timeout: 90_000,
};

function draft(checks) {
  const name = 'Branched input';
  const edge = node => ({ node, type: 'main', index: 0 });
  const set = (name, position, jsonOutput) => ({
    id: name, name, position, type: 'n8n-nodes-base.set', typeVersion: 3.5,
    parameters: { mode: 'raw', jsonOutput, options: {} },
  });
  return {
    workflow: {
      name: 'Observe distinct native invocations',
      nodes: [
        { id: 'start', name: 'Start', position: [0, 0], type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, parameters: {} },
        set('Upper branch', [200, -100], '{"value":"first"}'),
        set('Lower branch', [200, 100], '{"value":"second"}'),
        set('Shared result', [400, 0], '={{ JSON.stringify({ value: $json.value }) }}'),
      ],
      connections: {
        Start: { main: [[edge('Upper branch'), edge('Lower branch')]] },
        'Upper branch': { main: [[edge('Shared result')]] },
        'Lower branch': { main: [[edge('Shared result')]] },
      },
      settings: { timezone: 'UTC' },
    },
    cases: [{ name, input: [{}], http: [], stubs: [] }],
    checks: checks.map((check, index) => ({
      criterion: index + 1, case: name, node: 'Shared result', field: ['value'], output: 0, item: 0, ...check,
    })),
    untestedCriteria: [],
  };
}

test('Studio reads exact native invocations after two branches converge', proof, async () => {
  const result = await testStudioDraft(draft([
    { invocation: 0, expected: 'first' },
    { invocation: 1, expected: 'second' },
    { node: 'Lower branch', expected: 'second' },
  ]));
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.cases[0].invocationsMatched, true);
  assert.deepEqual(result.checks.map(check => [check.invocation, check.actual]), [[0, 'first'], [1, 'second'], [undefined, 'second']]);
  assert.equal(Object.hasOwn(result.checks[2], 'invocation'), false);
});

test('Studio fails ambiguous, missing, and wrong invocation checks even though the last output matches', proof, async () => {
  const result = await testStudioDraft(draft([
    { expected: 'second' },
    { invocation: 2, expected: 'second' },
    { invocation: 0, expected: 'second' },
  ]));
  assert.equal(result.cases[0].completed, true, JSON.stringify(result));
  assert.equal(result.cases[0].invocationsMatched, false);
  assert.equal(result.passed, false);
  assert.deepEqual(result.checks.map(check => check.passed), [false, false, false]);
  assert.match(result.diagnostic, /expected exactly one invocation, observed 2/);
  assert.match(result.checks[1].diagnostic, /invocation 3 was not observed/);
  assert.equal(Object.hasOwn(result.checks[0], 'actual'), false);
  assert.equal(result.checks[2].actual, 'first');
});

test('Studio rejects out-of-bounds invocation indexes', proof, async () => {
  await assert.rejects(testStudioDraft(draft([{ invocation: 50, expected: 'second' }])), {
    code: 'invalid_studio_plan', message: /invocation index must be an integer from 0 to 49/,
  });
});
