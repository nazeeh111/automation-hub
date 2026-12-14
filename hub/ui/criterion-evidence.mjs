import { invocationEvidenceVersion, maxInvocationIndex, possibleRepeatedInvocations } from '../studio/invocations.mjs';

// n8n assertions compare JSON values: property order is immaterial, array order is not.
function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
  }
  return value;
}

function assertionKey({ criterion, case: fixture, node, field, item, output, invocation, expected }) {
  return JSON.stringify([criterion, fixture, node, field, item, output, invocation, ordered(expected)]);
}

export function criterionEvidence(criteria, draft, test) {
  const planned = new Map();
  for (const check of draft.checks ?? []) {
    if (!planned.has(check.criterion)) planned.set(check.criterion, []);
    planned.get(check.criterion).push(check);
  }
  const manual = new Set(draft.untestedCriteria?.map(check => check.criterion));
  const results = new Map();
  if (draft.revision != null && test?.revision === draft.revision) {
    const legacy = test.invocationEvidenceVersion !== invocationEvidenceVersion;
    const repeated = legacy ? possibleRepeatedInvocations(draft.workflow) : new Set();
    for (const check of test.checks ?? []) {
      if (typeof check.passed !== 'boolean' || (check.passed && !Object.hasOwn(check, 'actual'))) continue;
      if (check.invocation !== undefined &&
          (!Number.isInteger(check.invocation) || check.invocation < 0 || check.invocation > maxInvocationIndex)) continue;
      if (legacy && check.passed && (check.invocation !== undefined || repeated.has(check.node))) continue;
      const key = assertionKey(check);
      if (!results.has(key)) results.set(key, []);
      const matches = JSON.stringify(ordered(check.actual)) === JSON.stringify(ordered(check.expected));
      results.get(key).push(check.passed && !matches ? {...check, passed:false} : check);
    }
  }

  return criteria.map((text, index) => {
    const number = index + 1;
    const assertions = (planned.get(number) ?? []).map(check => ({
      check, result: results.get(assertionKey(check))?.shift(),
    }));
    const needsManualReview = manual.has(number);
    const recorded = assertions.filter(({ result }) => result);
    let state = 'missing';
    if (recorded.some(({ result }) => !result.passed)) state = 'failed';
    else if (recorded.length) state = recorded.length < assertions.length || needsManualReview ? 'partial' : 'passed';
    else if (needsManualReview) state = 'manual';
    else if (assertions.length) state = 'untested';
    return { text, number, assertions, needsManualReview, state };
  });
}
