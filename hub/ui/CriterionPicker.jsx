import React, { useState } from 'react';

const cases = [
  ['Missing input', 'An item missing a required field is held with the field named; valid items in the same batch continue.'],
  ['Duplicate trigger', 'Delivering the same source event twice produces one completed result for its operation key.'],
  ['Wrong destination', 'An account or destination that differs from the approved one receives no write.'],
  ['File integrity', 'The file received at the destination matches the approved byte count and SHA-256 digest.'],
  ['Human handoff', 'An unanswered item stays paused. Answering its current checkpoint resumes only that item.'],
  ['Rate limit', 'After a rate-limit reply, the next attempt starts no earlier than the provider’s retry time. Completed items are not repeated.'],
  ['Asynchronous job', 'A pending job keeps its provider ID across restart. Only a terminal success can advance to delivery.'],
  ['Lost write reply', 'If the destination commits a write but its reply is lost, the workflow checks the original operation key before any retry.'],
  ['No matching receipt', 'Without a receipt matching this operation and destination, the external result remains unverified.'],
  ['Cancellation', 'Canceling a batch prevents new writes. Restarting it preserves previously completed items.'],
  ['Reporting replay', 'Replaying a delivered event preserves its delivery key and creates no second report at the receiver.'],
];

export default function CriterionPicker({ criteria, onChange, disabled }) {
  const [selected, setSelected] = useState('');
  const example = cases.find(([name]) => name === selected)?.[1];
  const lines = criteria.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const included = lines.includes(example);
  return <details className="hub-disclosure">
    <summary>Add a test case</summary>
    <label>Scenario<select aria-label="Scenario" value={selected} onChange={event => setSelected(event.target.value)} disabled={disabled}>
      <option value="">Choose a case</option>
      {cases.map(([name]) => <option key={name}>{name}</option>)}
    </select></label>
    {example && <>
      <p>{example}</p>
      <button type="button" className="hub-button" disabled={disabled || included || lines.length >= 12}
        onClick={() => onChange([criteria.trimEnd(), example].filter(Boolean).join('\n'))}>
        {included ? 'Already in criteria' : lines.length >= 12 ? '12 criteria reached' : 'Add to criteria'}
      </button>
    </>}
  </details>;
}
