import assert from 'node:assert/strict';
import test from 'node:test';
import { criterionEvidence } from '../hub/ui/criterion-evidence.mjs';
import { invocationEvidenceVersion } from '../hub/studio/invocations.mjs';

test('criterion evidence compares retained JSON and requires the observed value for a pass', () => {
  const planned = {criterion:1, case:'one', node:'Result', field:[], item:0, output:0, expected:{a:1,b:[1,2]}};
  const draft = {revision:'version-a',checks:[planned]};
  const reported = {...planned, expected:{b:[1,2],a:1}, passed:true};
  const state = result => criterionEvidence(['Match result'], draft, {revision:draft.revision, checks:[result]})[0].state;
  assert.equal(state({...reported, actual:{b:[1,2],a:1}}), 'passed');
  assert.equal(state({...reported, actual:{a:1,b:[2,1]}}), 'failed');
  assert.equal(state(reported), 'untested');
});

test('criterion evidence matches exact invocation identity without losing legacy single-invocation receipts', () => {
  const check = { criterion: 1, case: 'one', node: 'Result', field: [], item: 0, output: 0, expected: 'same value' };
  const explicit = { ...check, invocation: 0 };
  const receipt = { ...check, actual: check.expected, passed: true };
  const revision = 'version-a';
  const state = (assertion, result, evidence = {}) =>
    criterionEvidence(['Match result'], { revision, checks: [assertion] }, { revision, checks: [result], ...evidence })[0].state;
  const verified = { invocationEvidenceVersion };
  assert.equal(state(check, receipt), 'passed');
  assert.equal(state(check, { ...receipt, invocation: null }, verified), 'untested');
  assert.equal(state(explicit, receipt, verified), 'untested');
  assert.equal(state(explicit, { ...receipt, invocation: 1 }, verified), 'untested');
  assert.equal(state(explicit, { ...receipt, invocation: 0 }, verified), 'passed');
  assert.equal(state(explicit, { ...receipt, invocation: 0, actual: 'wrong' }, verified), 'failed');
});
