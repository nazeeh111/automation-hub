import React from 'react';
import { Status } from './AutomationParts.jsx';
import { criterionEvidence } from './criterion-evidence.mjs';

const labels = {
  passed: 'Assertions passed',
  partial: 'Partial evidence',
  failed: 'Assertion failed',
  manual: 'Manual review needed',
  untested: 'Not tested',
  missing: 'No assertion planned',
};

export default function CriterionEvidence({ criteria, codexCriteriaCount = 0, draft, test }) {
  if (!criteria.length) return null;
  return <section className="hub-run-evidence" aria-label="Acceptance criteria evidence">
    <h4>Acceptance criteria evidence</h4>
    <p className="hub-evidence-meta">Isolated checks; production behavior is unverified.</p>
    <ol className="hub-criteria" role="list">{criterionEvidence(criteria, draft, test).map(({ text, number, state, needsManualReview, assertions }) => (
      <li key={number}>
        <p>{number <= codexCriteriaCount && <small>AI-proposed · </small>}{text}</p>
        <Status value={state}>{labels[state]}</Status>
        {needsManualReview && state !== 'manual' && <p className="hub-evidence-meta">{labels.manual}</p>}
        {assertions.length > 0 && <details className="hub-disclosure">
          <summary>Review {assertions.length} {assertions.length === 1 ? 'assertion' : 'assertions'}</summary>
          <ul className="hub-checks" role="list">{assertions.map(({ check, result }, index) => (
            <li key={index}>
              <Status value={result ? (result.passed ? 'passed' : 'failed') : 'untested'}>
                {result ? undefined : 'No result'}
              </Status>
              <small>{check.case} · {check.node} · {check.field?.join('.') || 'Entire item'}
                {check.output != null && check.item != null &&
                  ` (${check.invocation === undefined ? 'single invocation' : `invocation ${check.invocation + 1}`}, output ${check.output + 1}, item ${check.item + 1})`}</small>
              <small>Expected <code>{JSON.stringify(check.expected) ?? '—'}</code>
                {result && <> · Observed <code>{JSON.stringify(result.actual) ?? 'No value recorded'}</code></>}</small>
              {result?.diagnostic && <small>{result.diagnostic}</small>}
            </li>
          ))}</ul>
        </details>}
      </li>
    ))}</ol>
  </section>;
}
