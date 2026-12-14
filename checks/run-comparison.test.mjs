import assert from 'node:assert/strict';
import test from 'node:test';
import { sampleRoute } from '../hub/sample/service.mjs';
import { compareRuns } from '../hub/ui/run-comparison.mjs';

const read = path => sampleRoute({ method: 'GET', path: '/api/sample/n8n' + path });
const sample = read('');
const scope = {
  instanceId: sample.connection.instanceId, workflowId: sample.defaultWorkflowId, sample: true,
  currentId: '1', otherId: '2',
};
const run = id => read('/workflows/sample-dispatch/executions/' + id);
const compare = (a = run('1'), b = run('2')) => compareRuns(a, b, scope);
const split = record => record.result.nodes.find(node => node.nodeId === 'match');
const change = b => compare(run('1'), b).rows.find(row => row.id === 'match');

test('two real success receipts describe different business outcomes, ports and files', () => {
  const a = run('1'), b = run('2');
  const stored = JSON.stringify([a, b]);
  assert.equal(a.instanceId, scope.instanceId);
  assert.equal(a.execution.status, 'success');
  assert.equal(b.execution.status, 'success');
  assert.notEqual(a.execution.versionId, b.execution.versionId);
  const report = compare(a, b);
  assert.deepEqual(report.records, [
    { outcomes: ['Released', 'Recheck queued'], files: [
      { name: 'dispatch-release.csv', nodeName: 'Build release CSV', extension: 'csv', mimeType: 'text/csv', size: '73 B' },
    ] },
    { outcomes: ['Held'], files: [] },
  ]);
  assert.equal(report.nodesCompared, 11);
  assert.equal(report.rows.length, 9);
  assert.equal(report.splits, 2);
  assert.deepEqual(report.rows.slice(0, 2).map(row => [row.id, ...row.readings.map(x => x.text)]), [
    ['match', 'P1 = 6 · P2 = 2', 'P1 = 0 · P2 = 6'],
    ['threshold', 'P1 = 1 · P2 = 0', 'P1 = 0 · P2 = 1'],
  ]);
  assert.equal(report.rows.find(row => row.id === 'csv').readings[1].text, 'No recorded attempt');
  assert.equal(JSON.stringify([a, b]), stored);
  assert.doesNotMatch(JSON.stringify(report), /North depot|Match slips|preview|expected|scanned/);
});

test('wrong identity, unfinished, retained partial, withheld and unbound data cannot supply a comparison', () => {
  for (const modify of [
    b => b.instanceId = 'different', b => b.sample = false,
    b => b.execution.workflowId = 'other', b => b.execution.id = '1',
    b => b.execution.status = 'waiting', b => b.result.evidenceState = 'partial',
    b => b.result.state = 'redacted', b => b.graphSource = 'unavailable',
    b => b.graph = null, b => b.result.evidenceState = 'unavailable',
    b => b.graph.nodes.push(b.graph.nodes[0]), b => b.graph.nodes[0].id = 'legacy-0',
    b => b.graph.nodes[0].name = b.graph.nodes[1].name, b => split(b).nodeId = null,
    b => b.result.nodes.push(split(b)), b => split(b).name = 'Other',
  ]) {
    const b = run('2');
    modify(b);
    const result = compare(run('1'), b);
    assert.ok(result.note, String(modify));
    assert.equal(result.records, undefined);
    assert.equal(result.rows, undefined);
  }
  const a = run('1');
  a.graphSource = 'current';
  assert.match(compare(a).note, /saved execution graph/);
});

test('port identity includes channel, index, attempt and observed zero', () => {
  const b = run('2');
  const report = split(b);
  const [attempt] = report.attempts;
  attempt.outputPorts.reverse();
  assert.equal(change(b).readings[1].text, 'P1 = 0 · P2 = 6');
  assert.equal(report.outputItemCount, 6);
  attempt.outputPorts[0].type = 'other';
  assert.equal(change(b).reason, 'Different ports reported');
  attempt.outputPorts[0].type = 'main';
  attempt.outputPorts.pop();
  assert.equal(change(b).reason, 'Different ports reported');
  assert.equal(change(b).readings[1].text, 'P2 = 6');
  attempt.outputPorts[0].count = null;
  assert.equal(change(b).reason, 'Incomplete');
  assert.doesNotMatch(change(b).readings[1].text, /0/);
  assert.equal(compare(run('1'), b).splits, 1);
});

test('same totals on repeated attempts still reveal changed routing', () => {
  const a = run('1'), b = run('2');
  const left = split(a), right = split(b);
  const first = structuredClone(left.attempts[0]), second = structuredClone(right.attempts[0]);
  left.attempts.push({ ...second, index: 1 });
  right.attempts.push({ ...first, index: 1 });
  for (const n of [left, right]) {
    n.runs = 2;
    n.outputItemCount = 14;
  }
  const row = compare(a, b).rows.find(r => r.id === 'match');
  assert.equal(row.reason, 'Port counts');
  assert.equal(row.readings[1].text, 'P1 = 0 · P2 = 6 / P1 = 6 · P2 = 2');
  assert.equal(change(b).reason, 'Attempt count');
  right.attempts.length = 1;
  assert.equal(compare(a, b).rows.find(r => r.id === 'match').reason, 'Incomplete');
});

test('actual IDs prevail over label and array order, replacements do not masquerade as count changes', () => {
  const b = run('2');
  b.graph.nodes.reverse();
  b.result.nodes.reverse();
  const match = b.graph.nodes.find(n => n.id === 'match');
  match.name = split(b).name = 'New label';
  assert.equal(change(b).name, 'Receipt matches? / New label');
  match.typeVersion++;
  assert.equal(change(b).reason, 'Node definition');
  match.id = split(b).nodeId = 'other';
  assert.equal(change(b).reason, 'Graph membership');
  assert.equal(change(b).readings[1].text, 'Outside this graph');
});

test('identical projections do not imply any external effects or present a difference', () => {
  const a = run('1'), b = structuredClone(a);
  b.execution.id = '2';
  assert.deepEqual(compare(a, b).rows, []);
  split(b).failed = true;
  assert.equal(compare(a, b).rows[0].reason, 'Failure flag');
});

test('a later failure stays visible alongside a changed split', () => {
  const a = run('1'), b = structuredClone(a);
  b.execution.id = '2';
  b.execution.status = 'error';
  for (const [record, failed] of [[a, false], [b, true]]) {
    const r = split(record);
    r.failed = failed;
    r.runs = 2;
    const later = structuredClone(r.attempts[0]);
    later.index = 1;
    later.status = failed ? 'error' : 'success';
    later.outputPorts.forEach(port => { port.count = 0; });
    r.attempts.push(later);
  }
  for (const port of split(b).attempts[0].outputPorts) port.count = port.index ? 6 : 2;
  const pair = compare(a, b);
  assert.equal(pair.splits, 1);
  const [first] = pair.rows;
  assert.equal(first.id, 'match');
  assert.equal(first.reason, 'Port counts');
  assert.match(first.readings[1].detail, /Error reported.*error/);
  assert.match(first.readings[0].detail, /No error reported/);
  split(b).attempts[1].outputPorts.pop();
  assert.equal(compare(a, b).splits, 0);
  assert.equal(compare(a, b).rows[0].reason, 'Different ports reported');
});

test('file metadata distinguishes equal names and never includes contents', () => {
  const a = run('1'), b = structuredClone(a);
  b.execution.id = '2';
  const [file] = b.result.artifacts;
  Object.assign(file, { size: '104 B', contents: 'private content' });
  const pair = compare(a, b);
  assert.deepEqual(pair.records.map(r => r.files[0].size), ['73 B', '104 B']);
  assert.doesNotMatch(JSON.stringify(pair), /private content/);
  file.size = null;
  assert.equal(compare(a, b).records[1].files[0].size, null);
  file.size = 0;
  assert.equal(compare(a, b).records[1].files[0].size, 0);
});
