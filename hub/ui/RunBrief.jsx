import React from 'react';
import { label } from './AutomationParts.jsx';

function nextTrigger(history, sample) {
  if (sample) return 'Recording only';
  if (!history || history.observationState === 'offline' || history.observations?.graph?.observationState === 'offline') return 'Awaiting observation';
  const { schedules, workflow } = history;
  if (workflow?.active === false || workflow?.archived) return 'Not published';
  const entry = schedules?.upcoming?.entries?.find(row => Date.parse(row.start) > Date.now());
  if (entry && (entry.timezone || schedules.timezone)) {
    const timeZone = entry.timezone || schedules.timezone;
    const display = new Intl.DateTimeFormat(undefined, {timeZone, month:'short', day:'numeric',
      year:'numeric', hour:'numeric', minute:'2-digit', timeZoneName:'short'}).format(new Date(entry.start));
    return <>{schedules.upcoming.state === 'partial' ? 'Partial projection' : 'Projected'} · <time dateTime={entry.start} title={timeZone}>{display}</time></>;
  }
  if (schedules?.state === 'none') return 'No scheduled start';
  return 'Next start unknown';
}

// Only terminal nodes of the executed graph can supply a workflow-level preview.
// A status in an intermediate row describes that row, not the run's outcome.
function reportedOutcomes(graph, result) {
  if (!graph || !result?.nodes || result.state !== 'available') return [];
  const upstream = new Set(graph.edges.map(edge => edge.source));
  const terminals = new Set(graph.nodes.filter(node => !upstream.has(node.id)).map(node => node.id));
  return [...new Set(result.nodes.filter(node => terminals.has(node.nodeId))
    .flatMap(node => (node.preview ?? []).map(row => row.outcome ?? row.status ?? row.summary))
    .filter(status => typeof status === 'string' && status.trim()))];
}

export default function RunBrief({ history, data, sample, children }) {
  const execution = data?.execution;
  const result = data?.result;
  const outcomes = reportedOutcomes(data?.graphSource && data.graphSource !== 'execution' ? null : data?.graph, result);
  const status = execution?.status ?? history?.workflow?.latestExecution?.status;
  const stale = !sample && (data?.observationState === 'offline' ||
    !execution && history?.workflow?.latestExecution?.observationState === 'offline');
  const outcome = status === 'success' ? 'Succeeded in n8n' :
    status ? label(status) + ' in n8n' : history?.workflow?.latestExecutionState === 'absent' ? 'No runs observed' : 'Outcome unavailable';
  const recorded = result?.nodes?.length;
  const preview = outcomes.slice(0, 2).join(' · ');
  return <section className="viz-run-brief" aria-label="Automation summary">
    <div className="viz-run-facts">
      <div><span>{stale ? 'Last known execution' : execution ? 'Execution outcome' : 'Latest execution'}</span>
        <strong>{outcome}</strong>
        {preview && <small>Terminal output: {preview.length > 120 ? `${preview.slice(0, 119)}…` : preview}
          {outcomes.length > 2 && ` · ${outcomes.length - 2} more in node outputs`}</small>}
        <small>{execution || status ? 'External effect unverified' : 'No outcome evidence'}</small></div>
      <div><span>Progress</span><strong>{recorded ? `${recorded} ${recorded === 1 ? 'node' : 'nodes'} reported` :
        ['running', 'waiting', 'new'].includes(status) ? 'Execution in progress' :
          status ? 'No node counts available' : 'No progress reported'}</strong>
        {result?.evidenceState === 'partial' && <small>Partial execution evidence</small>}</div>
      <div><span>Next trigger</span><strong>{nextTrigger(history, sample)}</strong></div>
    </div>
    {children}
  </section>;
}
