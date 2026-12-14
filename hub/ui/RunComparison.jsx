import React, { useEffect, useState } from 'react';
import { label, Loading, Timestamp, useResource } from './AutomationParts.jsx';
import { compareRuns, isFinished } from './run-comparison.mjs';

function Reading({ text, detail }) {
  const value = <>{text}{detail && <small>{detail}</small>}</>;
  return <td>{text.length + detail.length > 120 ?
    <details><summary>Show attempts</summary>{value}</details> : value}</td>;
}

function Comparison({ current, other, scope }) {
  const [all, showAll] = useState(false);
  const comparison = compareRuns(current, other, scope);
  if (comparison.note) return <p className="hub-muted" role="status">{comparison.note}</p>;
  const { rows, nodesCompared, records, splits } = comparison;
  const [left, right] = [current.execution.versionId, other.execution.versionId];
  const version = !left || !right ? 'Version missing' :
    left === right ? 'Same executed version' : 'Different executed versions';
  const runs = [current, other];

  return <>
    <p role="status">{version} · {splits} {splits === 1 ? 'split' : 'splits'} with different port counts</p>
    <div className="run-pair">
      {runs.map(({ execution, observedAt, observationState }, i) => (
        <div key={execution.id}>
          <strong>Run {execution.id} · {label(execution.status)}</strong>
          <span className="run-result">{records[i].outcomes.join(' · ') || 'No terminal label recorded'}</span>
          {records[i].files.length ? records[i].files.map((file, j) =>
            <small key={j}><span>{file.name || 'Unnamed file'}</span>{' · '}
              {file.size == null ? 'Size unknown' : typeof file.size === 'number' ? file.size + ' bytes' : file.size}
              {' · '}{file.nodeName || 'Producer unknown'}{' · '}{file.mimeType || 'Type unknown'}
              {' · '}{file.extension ? '.' + file.extension : 'Extension unknown'}</small>) :
            <small>No file metadata recorded</small>}
          <small>{scope.sample ? 'Captured' : observationState === 'offline' ? 'Last known' : 'Observed'}{' '}
            <Timestamp value={observedAt} fallback="time unavailable" /></small>
          <small>Version <code>{execution.versionId ?? 'unknown'}</code></small>
        </div>
      ))}
    </div>
    {rows.length ? <>
      <table>
        <caption>Differences and gaps · {rows.length} of {nodesCompared} nodes with reports</caption>
        <thead><tr><th scope="col">Node</th>
          {runs.map(r => <th key={r.execution.id} scope="col">Run {r.execution.id}</th>)}</tr></thead>
        <tbody>{(all ? rows : rows.slice(0, 5)).map(row => (
          <tr key={row.id}><th scope="row">{row.name}<small>{row.reason}</small></th>
            {row.readings.map((reading, i) => <Reading key={i} {...reading} />)}</tr>
        ))}</tbody>
      </table>
      {rows.length > 5 && <button className="hub-button" type="button" aria-expanded={all} onClick={() => showAll(!all)}>
        {all ? 'Show first five' : 'Show all ' + rows.length + ' rows'}
      </button>}
      <p className="hub-muted">P1 and P2 count items on outputs 1 and 2. A slash separates attempts. A missing record leaves the step unverified.</p>
    </> : <p>The recorded attempts show no count or status differences.</p>}
    <p className="hub-muted">Rows match by saved node ID. Check file contents and delivery at the destination.</p>
  </>;
}

export default function RunComparison({ api, history, historyError, retryHistory, current, instanceId,
  workflowId, currentId, sample, executionRoute }) {
  const [selected, select] = useState('');
  const list = history?.workflow?.id === workflowId ? history : null;
  const candidates = (list?.executions ?? []).filter(run =>
    run.workflowId === workflowId && run.id !== currentId && isFinished(run));
  const otherId = candidates.some(run => run.id === selected) ? selected : '';
  // A lost selection must not start a new request when the list returns.
  // null distinguishes a lost choice from a deliberately cleared one.
  useEffect(() => {
    if (selected && !otherId) select(null);
  }, [selected, otherId]);
  const observation = list?.observations?.executions;
  const coverage = list?.coverage?.executions;
  const retained = !sample && (historyError || (observation?.observationState ?? list?.observationState) === 'offline');
  const partial = list && coverage !== 'complete';
  if (!candidates.length && !partial && !retained && selected === '') return null;

  return <section className="run-compare" aria-label="Compare executions">
    {retained && <p className="hub-muted" role="status">
      {list ? <>Last known history from <Timestamp value={observation?.observedAt ?? list.observedAt}
        fallback="an earlier read" />.</> : 'Execution history is unavailable.'}
      {retryHistory && <button className="hub-button" type="button" onClick={retryHistory}>Refresh history</button>}
    </p>}
    {partial && <p className="hub-muted">Execution history · {label(coverage)} coverage. Some runs may be missing.</p>}
    {selected !== '' && !otherId && <p role="status">The selected run is no longer listed. Choose again when it appears.</p>}
    {!candidates.length ? <p>No other finished run in the available history.</p> :
      <label className="viz-snapshot-select">Compare with
        <select value={otherId} onChange={event => select(event.target.value)}>
          <option value="">Choose a finished run</option>
          {candidates.map(run => <option key={run.id} value={run.id}>Run {run.id} · {label(run.status)}</option>)}
        </select>
      </label>}
    {otherId && <SelectedRun key={otherId} api={api} current={current} path={executionRoute(workflowId, otherId)}
      scope={{ instanceId, workflowId, currentId, otherId, sample }} />}
  </section>;
}

function SelectedRun({ api, path, current, scope }) {
  const { data, loading, error, refresh } = useResource(api, path);
  return <>
    {!scope.sample && <button className="hub-button" type="button" disabled={loading}
      onClick={refresh}>Read comparison again</button>}
    {loading ? <Loading>Reading run {scope.otherId}…</Loading> :
      error ? <p role="alert">Could not read run {scope.otherId}. {error}</p> :
      <Comparison current={current} other={data} scope={scope} />}
  </>;
}
