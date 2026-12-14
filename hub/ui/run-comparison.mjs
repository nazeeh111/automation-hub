// Each side of a comparison is the projection of one saved execution.
// An absent port, withheld data and a recorded empty output are different.
const finished = new Set(['success', 'error', 'canceled', 'crashed']);
export const isFinished = execution => finished.has(execution?.status);

export function reportedOutcomes(graph, result) {
  if (!graph || !result?.nodes || result.state !== 'available') return [];
  const upstream = new Set(graph.edges.map(edge => edge.source));
  const terminals = new Set(graph.nodes.filter(node => !upstream.has(node.id)).map(node => node.id));
  return [...new Set(result.nodes.filter(node => terminals.has(node.nodeId))
    .flatMap(node => (node.preview ?? []).map(row => row.outcome ?? row.status ?? row.summary))
    .filter(status => typeof status === 'string' && status.trim()))];
}

function recordedRun(data) {
  const { graph, result, execution } = data;
  if (!isFinished(execution)) return { note: 'Choose a finished execution.' };
  if (result?.state === 'redacted') return { note: 'n8n withheld the execution data.' };
  if (data.graphSource !== 'execution' || !graph) return { note: 'No saved execution graph.' };
  if (result?.state !== 'available' || result.evidenceState !== 'available') {
    return { note: result?.evidenceState === 'partial' ? 'Only partial evidence was recorded.' : 'Node evidence is unavailable.' };
  }

  // The observer assigns legacy-N display IDs by array position. Never
  // align them across versions. Snapshot node names originally bound attempts.
  const nodes = new Map();
  const names = new Set();
  for (const node of graph.nodes) {
    if (!node.id || /^legacy-\d+$/.test(node.id) || nodes.has(node.id) || names.has(node.name)) {
      return { note: 'The saved graph lacks unique, stable node identifiers.' };
    }
    nodes.set(node.id, { node });
    names.add(node.name);
  }
  const recorded = new Set();
  for (const report of result.nodes) {
    const entry = nodes.get(report.nodeId);
    if (!entry || entry.report || report.name !== entry.node.name) {
      return { note: 'The attempts cannot be matched uniquely to the saved graph.' };
    }
    entry.report = report;
    recorded.add(report.nodeId);
  }
  return {
    nodes, recorded, outcomes: reportedOutcomes(graph, result),
    files: (result.artifacts ?? []).map(({ name, nodeName, mimeType, extension, size }) =>
      ({ name, nodeName, mimeType, extension, size })),
  };
}

function readings(entry) {
  if (!entry) return { text: 'Outside this graph' };
  const { report } = entry;
  if (!report) return { text: 'No recorded attempt' };
  const unavailable = { text: 'Incomplete counts' };
  if (!report.runs || report.attempts.length !== report.runs) return unavailable;
  const structure = [], counts = [], states = [], lines = [];
  for (const [i, attempt] of report.attempts.entries()) {
    if (attempt.index !== i || !attempt.outputPorts.length) return unavailable;
    const sorted = [...attempt.outputPorts].sort((a, b) =>
      a.type < b.type ? -1 : a.type > b.type ? 1 : a.index - b.index);
    const keys = sorted.map(p => p.type + '/' + p.index);
    if (new Set(keys).size !== keys.length || sorted.some(p => p.type === 'unknown' ||
      !Number.isSafeInteger(p.count) || p.count < 0 || !Number.isSafeInteger(p.index) || p.index < 0)) return unavailable;
    structure.push(keys);
    counts.push(sorted.map(p => p.count));
    states.push(attempt.status);
    lines.push(sorted.map(p => (p.type === 'main' ? 'P' : p.type + ' ') +
      (p.index + 1) + ' = ' + p.count).join(' · '));
  }
  if (counts.flat().reduce((a, b) => a + b, 0) !== report.outputItemCount) return unavailable;
  return {
    structure: JSON.stringify(structure), values: JSON.stringify(counts), states: JSON.stringify(states),
    multiple: counts.some(p => p.length > 1), text: lines.join(' / '),
  };
}

function difference(a, b, left, right) {
  if (!a || !b) return 'Graph membership';
  if (!a.report || !b.report) return 'One report';
  if (a.node.type !== b.node.type || a.node.typeVersion !== b.node.typeVersion ||
      a.node.disabled !== b.node.disabled) return 'Node definition';
  if (a.report.runs !== b.report.runs) return 'Attempt count';
  if (!left.structure || !right.structure) return 'Incomplete';
  if (left.structure !== right.structure) return 'Different ports reported';
  if (left.values !== right.values) return left.multiple ? 'Port counts' : 'Item count';
  if (a.report.failed !== b.report.failed) return 'Failure flag';
  if (left.states !== right.states) return 'Attempt status';
  if (a.node.name !== b.node.name) return 'Renamed';
  return null;
}

export function compareRuns(current, other, { instanceId, workflowId, sample, currentId, otherId }) {
  function matches(data, id) {
    return id && workflowId && instanceId && data?.instanceId === instanceId &&
      data.execution?.workflowId === workflowId && data.execution.id === id &&
      Boolean(data.sample) === Boolean(sample);
  }
  if (!matches(current, currentId) || !matches(other, otherId) || currentId === otherId) {
    return { note: 'Select two different runs of the same workflow and connection.' };
  }
  const a = recordedRun(current);
  if (a.note) return { note: 'Run ' + currentId + ' · ' + a.note };
  const b = recordedRun(other);
  if (b.note) return { note: 'Run ' + otherId + ' · ' + b.note };
  function describe(entry, peer, reason) {
    const { node, report } = entry ?? {};
    if (reason === 'Node definition') return [node.type, node.typeVersion, node.disabled ? 'disabled' : 'enabled'].join(' · ');
    if (!report) return '';
    const details = [];
    if (report.failed || peer?.report?.failed) details.push(report.failed ? 'Error reported' : 'No error reported');
    if (report.runs > 1 || reason === 'Attempt status' || report.failed || peer?.report?.failed) {
      details.push(report.attempts.map(row => row.status || 'unknown').join(' / '));
    }
    return details.join(' · ');
  }
  const rows = [];
  const recorded = new Set([...a.recorded, ...b.recorded]);
  for (const id of recorded) {
    const first = a.nodes.get(id), second = b.nodes.get(id);
    const left = readings(first), right = readings(second);
    const reason = difference(first, second, left, right);
    if (!reason) continue;
    const names = new Set([first?.node.name, second?.node.name].filter(Boolean));
    rows.push({ id, name: [...names].join(' / '), reason, readings: [
      { text: left.text, detail: describe(first, second, reason) },
      { text: right.text, detail: describe(second, first, reason) },
    ] });
  }
  // Surface changed splits even if their totals did not change. We cannot
  // infer a causal order from runData keys or the layout of the graph.
  const splits = rows.filter(row => row.reason === 'Port counts');
  return {
    records: [a, b].map(({ outcomes, files }) => ({ outcomes, files })),
    nodesCompared: recorded.size, splits: splits.length,
    rows: [...splits, ...rows.filter(row => row.reason !== 'Port counts')],
  };
}
