import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import { label, safeLink } from './AutomationParts.jsx';
import './graph.css';

const nodeWidth = 176;
const nodeHeight = 64;
const empty = [];
const directions = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
const humanize = value => label(value.replace(/([a-z0-9])([A-Z])/g, '$1 $2'));
const localType = type => type?.split('.').at(-1) ?? '';
const typeName = type => localType(type) ? humanize(localType(type)) : 'Type not reported';
const count = (value, noun) => `${value.toLocaleString()} ${noun}${value === 1 ? '' : 's'}`;
const edgeKey = ({ source, target, type, sourceIndex, targetIndex }) => JSON.stringify([source, target, type, sourceIndex, targetIndex]);
const activeStates = new Set(['running', 'waiting', 'new', 'queued']);

function glyph(type) {
  const kind = localType(type);
  if (/^(cron|scheduleTrigger|wait)$/i.test(kind)) return 'clock';
  if (/trigger$|^webhook$/i.test(kind)) return 'trigger';
  if (/^(if|switch|filter|merge)$/i.test(kind)) return 'workflow';
  if (/^(splitInBatches|loopOverItems)$/i.test(kind)) return 'refresh';
  if (/^(code|function|functionItem)$/i.test(kind)) return 'code';
  if (/^(set|aggregate|summarize|extractFromFile|convertToFile)$/i.test(kind)) return 'document';
  if (/^(httpRequest|respondToWebhook)$/i.test(kind)) return 'network';
  return 'step';
}

function GraphGlyph({ name }) {
  const path = {
    trigger: 'm13 2-8 12h6l-1 8 9-12h-6l1-8Z',
    code: 'm8 6-6 6 6 6m8-12 6 6-6 6m-2-15-4 18',
    network: 'M3 12h18M12 3a14 14 0 0 1 0 18m0-18a14 14 0 0 0 0 18M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
    step: 'm12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Zm-8 4.5L12 12l8-4.5M12 12v9',
    fit: 'M9 4H4v5m11-5h5v5m0 6v5h-5M4 15v5h5',
    close: 'm6 6 12 12m0-12L6 18',
  }[name];
  if (!path) return <Icon name={name} />;
  return <svg aria-hidden="true" className="hub-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>;
}

function portOffset(ports, key) {
  if (ports.size === 1) return nodeHeight / 2;
  return 12 + ports.get(key) * (nodeHeight - 24) / (ports.size - 1);
}

function routeEdge(from, to, output, input) {
  const x = from.x + nodeWidth;
  const y = from.y + output;
  const tx = to.x;
  const ty = to.y + input;
  if (tx >= x + 24) {
    const bend = (tx - x) / 2;
    return { path: `M${x} ${y} C${x + bend} ${y} ${tx - bend} ${ty} ${tx} ${ty}`,
      labelX: x + bend, labelY: y };
  }
  const toBelow = to.y > from.y;
  const lane = toBelow ? to.y + nodeHeight + 22 + input / 4 : to.y - 22 - input / 4;
  const a = x + 18;
  const b = tx - 18;
  const sign = Math.sign(lane - y);
  return {
    path: `M${x} ${y} Q${a} ${y} ${a} ${y + sign * 12} V${lane - sign * 8} Q${a} ${lane} ${a - 8} ${lane} H${b + 8} Q${b} ${lane} ${b} ${lane - sign * 8} V${ty + sign * 12} Q${b} ${ty} ${tx} ${ty}`,
    labelX: (x + tx) / 2, labelY: lane,
  };
}

function coordinateScale(nodes) {
  // Widen a tight native layout uniformly; Hub cards are wider than n8n's node icons.
  const width = nodeWidth + 28;
  const height = nodeHeight + 16;
  const limit = 2.5;
  const cells = new Map();
  const visited = new Set();
  let scale = 1;
  for (const { position } of nodes) {
    if (!position || !position.every(Number.isFinite)) continue;
    const [x, y] = position;
    const point = `${x}:${y}`;
    if (visited.has(point)) continue;
    visited.add(point);
    const column = Math.floor(x / width);
    const row = Math.floor(y / height);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const [left, top] of cells.get(`${column + dx}:${row + dy}`) ?? empty) {
          const distance = Math.max(Math.abs(x - left) / width, Math.abs(y - top) / height);
          scale = Math.max(scale, 1 / distance);
          if (scale >= limit) return limit;
        }
      }
    }
    const cell = `${column}:${row}`;
    if (!cells.has(cell)) cells.set(cell, []);
    cells.get(cell).push(position);
  }
  return scale;
}

function makeDiagram(graph) {
  // Keep one coordinate system for all native positions and the SVG paths.
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const node of graph.nodes) {
    if (!Number.isFinite(node.position?.[0]) || !Number.isFinite(node.position?.[1])) continue;
    left = Math.min(left, node.position[0]);
    top = Math.min(top, node.position[1]);
    right = Math.max(right, node.position[0]);
    bottom = Math.max(bottom, node.position[1]);
  }
  const hasNativePositions = Number.isFinite(left);
  if (!hasNativePositions) left = top = right = bottom = 0;

  const scale = coordinateScale(graph.nodes);
  const padding = 52;
  let unplaced = 0;
  let width = (right - left) * scale + nodeWidth + padding * 2;
  let height = (bottom - top) * scale + nodeHeight + padding * 2;
  const byId = new Map();
  for (const node of graph.nodes) {
    const hasPosition = Number.isFinite(node.position?.[0]) && Number.isFinite(node.position?.[1]);
    const slot = hasPosition ? 0 : unplaced++;
    const x = padding + (hasPosition ? (node.position[0] - left) * scale : (slot % 4) * 232);
    const y = padding + (hasPosition ? (node.position[1] - top) * scale
      : (Math.floor(slot / 4) + Number(hasNativePositions)) * 120 + (bottom - top) * scale);
    width = Math.max(width, x + nodeWidth + padding);
    height = Math.max(height, y + nodeHeight + padding);
    byId.set(node.id, { ...node, x, y, inputs: new Map(), outputs: new Map(), incoming: [], outgoing: [] });
  }

  const edges = [];
  for (const [index, edge] of graph.edges.entries()) {
    const from = byId.get(edge.source);
    const to = byId.get(edge.target);
    if (!from || !to) continue;
    const output = `${edge.type}:${edge.sourceIndex}`;
    const input = `${edge.type}:${edge.targetIndex}`;
    if (!from.outputs.has(output)) from.outputs.set(output, from.outputs.size);
    if (!to.inputs.has(input)) to.inputs.set(input, to.inputs.size);
    const link = { index, edge, from, to, output, input, key: edgeKey(edge) };
    from.outgoing.push(link);
    to.incoming.push(link);
    edges.push(link);
  }
  for (const link of edges) {
    const { edge, from, to, output, input } = link;
    const channel = edge.type && edge.type !== 'main' ? humanize(edge.type) : '';
    link.title = [channel, from.outputs.size > 1 && Number.isInteger(edge.sourceIndex) ? `Output ${edge.sourceIndex + 1}` : '']
      .filter(Boolean).join(' · ');
    link.targetPort = to.inputs.size > 1 && Number.isInteger(edge.targetIndex) ? `Input ${edge.targetIndex + 1}` : '';
    Object.assign(link, routeEdge(from, to, portOffset(from.outputs, output), portOffset(to.inputs, input)));
  }
  const nodes = [...byId.values()];
  const entry = nodes.reduce((first, node) => {
    if (!first || Number(!first.incoming.length) < Number(!node.incoming.length)) return node;
    if (Boolean(first.incoming.length) === Boolean(node.incoming.length) &&
      (node.x < first.x || node.x === first.x && node.y < first.y)) return node;
    return first;
  }, null);
  return { byId, nodes, edges, entry, width, height };
}

function evidenceById(nodes, runNodes, result, execution) {
  const names = new Map();
  const legacyReports = new Map();
  const reportsById = new Map();
  const artifacts = new Map();
  const ids = new Set(nodes.map(node => node.id));
  const unmatched = new Set();
  for (const node of nodes) names.set(node.name, (names.get(node.name) ?? 0) + 1);
  for (const report of runNodes) {
    const reports = Object.hasOwn(report, 'nodeId') ? reportsById : legacyReports;
    const key = Object.hasOwn(report, 'nodeId') ? report.nodeId : report.name;
    if (reports === reportsById && !ids.has(key)) unmatched.add(report.name);
    reports.set(key, reports.has(key) ? null : report);
  }
  for (const artifact of result?.artifacts ?? empty) {
    if (!artifacts.has(artifact.nodeName)) artifacts.set(artifact.nodeName, []);
    artifacts.get(artifact.nodeName).push(artifact);
  }
  return new Map(nodes.map(({ id, name }) => {
    const uniqueName = names.get(name) === 1;
    const run = reportsById.get(id) ?? (uniqueName ? legacyReports.get(name) : null);
    const ambiguous = !run && (!uniqueName || reportsById.get(id) === null || legacyReports.get(name) === null || unmatched.has(name));
    const error = uniqueName && result?.error?.nodeName === name ? result.error : null;
    const failed = Boolean(run?.failed || error);
    const lastStatus = run?.attempts?.at(-1)?.status;
    const active = !failed && activeStates.has(execution?.status) && activeStates.has(lastStatus)
      ? label(lastStatus === 'new' ? 'queued' : lastStatus) : null;
    const completed = !failed && (lastStatus === 'success' || execution?.status === 'success' && run?.runs > 0 && run.failed === false);
    return [id, { ambiguous, run, error, artifacts: uniqueName ? artifacts.get(name) ?? empty : empty, failed, completed, active }];
  }));
}

function NodeError({ error }) {
  return <>
    <p>{[error.kind, error.httpStatus && `HTTP ${error.httpStatus}`].filter(Boolean).join(' · ')}</p>
    {error.message && <p>{error.message}</p>}
    {error.messageOmitted && <p className="hub-graph-note">The error message was omitted from this view.</p>}
  </>;
}

function AttemptFacts({ attempt }) {
  return <>
    <span>{[attempt.status && label(attempt.status), attempt.executionTime != null && `${attempt.executionTime} ms`]
      .filter(Boolean).join(' · ')}</span>
    {attempt.outputPorts?.length > 0 && <dl className="hub-graph-facts">
      {attempt.outputPorts.map(({ type, index, count: items }) => <div key={`${type}:${index}`}>
        <dt>{type && type !== 'main' ? `${humanize(type)} · ` : ''}Output {index + 1}</dt>
        <dd>{items == null ? 'Count not available' : count(items, 'item')}</dd>
      </div>)}
    </dl>}
    {attempt.error && <NodeError error={attempt.error} />}
  </>;
}

function Attempts({ attempts }) {
  return <details className="hub-disclosure hub-graph-attempts">
    <summary>Recorded attempts ({attempts.length})</summary>
    <ol>{attempts.map(attempt => <li key={attempt.index}>
      <strong>Attempt {attempt.index + 1}</strong>
      <AttemptFacts attempt={attempt} />
    </li>)}</ol>
  </details>;
}

function NodeInspector({ node, evidence, snapshot, schedules, executionView, resultState, partial, currentStatus, nativeUrl,
  observed, chosenAttempt, heading, close, controlId }) {
  if (!node) return <div id={controlId} className="hub-graph-cleared">Select a node to inspect its details.</div>;
  const { ambiguous, run, error, artifacts, failed, completed, active } = evidence;
  const rows = run?.preview?.filter(row => Object.keys(row).length) ?? empty;
  const trigger = !executionView && schedules?.triggers?.find(trigger => trigger.nodeId === node.id);
  const transfers = new Set([...node.incoming, ...node.outgoing].filter(link => observed.has(link.key))).size;
  return <aside className="hub-graph-inspector" id={controlId} aria-labelledby={`${controlId}-name`}>
    <header>
      <div className="hub-graph-inspector-icon"><GraphGlyph name={glyph(node.type)} /></div>
      <div>
        <h3 id={`${controlId}-name`} tabIndex={0} ref={heading}>{node.name}</h3>
        <p>{typeName(node.type)} · {executionView ? 'Executed graph' : 'Workflow graph'}</p>
      </div>
      <button type="button" className="hub-button hub-icon-button" aria-label="Clear node selection" onClick={close}>
        <GraphGlyph name="close" />
      </button>
    </header>
    {(!executionView || node.disabled) && <dl className="hub-graph-facts">
      {!executionView && <><div><dt>Incoming</dt><dd>{node.incoming.length.toLocaleString()}</dd></div>
        <div><dt>Outgoing</dt><dd>{node.outgoing.length.toLocaleString()}</dd></div></>}
      {node.disabled && <div><dt>Configuration</dt><dd>Disabled</dd></div>}
      {!executionView && node.typeVersion != null && <div><dt>Node type version</dt><dd>{node.typeVersion}</dd></div>}
    </dl>}
    {trigger && <div className="hub-graph-inspector-block">
      <h4>Schedule trigger</h4>
      {schedules.timezone && <p>{schedules.timezone}</p>}
      {trigger.rules.map((rule, index) => <dl className="hub-graph-facts" key={index}>
        {Object.entries(rule).map(([key, value]) => <div key={key}>
          <dt>{humanize(key)}</dt><dd>{Array.isArray(value) ? value.join(', ') : String(value)}</dd>
        </div>)}
      </dl>)}
    </div>}
    {executionView && <>
      {resultState === 'redacted' && <p className="hub-graph-note">n8n redacted execution data</p>}
      {ambiguous ? <p className="hub-graph-note">This node name cannot be matched uniquely to the execution evidence.</p>
        : <div className="hub-graph-inspector-block">
          {resultState === 'unavailable' && !activeStates.has(currentStatus) &&
            <p className="hub-graph-note">Execution evidence is unavailable.</p>}
          {(run || failed || artifacts.length > 0 || transfers > 0) && <dl className="hub-graph-facts">
            <div><dt>Evidence</dt><dd data-failed={failed} data-completed={completed} data-active={Boolean(active)}>
              {failed ? 'Failed' : active ?? (completed ? 'Completed' : 'Reported by n8n')}</dd></div>
            {run?.runs != null && <div><dt>Runs</dt><dd>{run.runs.toLocaleString()}</dd></div>}
            {run?.outputItemCount != null && <div><dt>Output items</dt><dd>{run.outputItemCount.toLocaleString()}</dd></div>}
            {run?.executionTime != null && <div><dt>Recorded duration</dt><dd>{run.executionTime} ms</dd></div>}
            {transfers > 0 && <div><dt>Transfers reported</dt><dd>{transfers.toLocaleString()}</dd></div>}
          </dl>}
          {!run && !failed && !artifacts.length && !transfers && (activeStates.has(currentStatus) || resultState === 'available') &&
            <p className="hub-graph-note">{activeStates.has(currentStatus) ? 'n8n has not supplied progress for this node.'
              : 'No evidence was returned for this node.'}</p>}
          {partial && run && <p className="hub-graph-note">Only recorded attempts are available.</p>}
          {chosenAttempt && <div className="hub-graph-inspector-block hub-graph-trace-evidence">
            <h4>Attempt {chosenAttempt.index + 1}</h4>
            <AttemptFacts attempt={chosenAttempt} />
          </div>}
          {(rows.length > 0 || run?.outputItemCount > 0) && <div className="hub-graph-inspector-block">
            <h4>Output fields</h4>
            {rows.length === 0 && <p className="hub-graph-note">No output fields were included in the safe preview.</p>}
            {rows.map((row, index) => <dl className="hub-graph-facts hub-graph-output" key={index}>
              {Object.entries(row).map(([key, value]) => <div key={key}>
                <dt>{humanize(key)}</dt><dd>{value === null ? 'Null' : String(value)}</dd>
              </div>)}
            </dl>)}
          </div>}
          {error && <div className="hub-graph-inspector-block">
            <h4>Error details</h4>
            <NodeError error={error} />
          </div>}
          {run?.attempts?.length > 0 && <Attempts attempts={run.attempts} />}
          {artifacts.length > 0 && <div className="hub-graph-inspector-block">
            <h4>Artifact metadata</h4>
            <ul>{artifacts.map((artifact, index) => <li key={index}>
              <strong>{artifact.name ?? 'Unnamed artifact'}</strong>
               <span>{[artifact.mimeType, artifact.extension && `.${artifact.extension}`,
                 typeof artifact.size === 'number' ? count(artifact.size, 'byte') : artifact.size].filter(Boolean).join(' · ')}</span>
               {artifact.preview?.length > 0 && <div className="hub-graph-inspector-block">
                 <h4>Report preview</h4>
                 {artifact.preview.map((row, index) => <dl className="hub-graph-facts hub-graph-output" key={index}>
                   {Object.entries(row).map(([key, value]) => <div key={key}><dt>{humanize(key)}</dt><dd>{value}</dd></div>)}
                 </dl>)}
               </div>}
            </li>)}</ul>
            {nativeUrl && <a href={nativeUrl} target="_blank" rel="noreferrer">Inspect file in n8n <Icon name="external" /></a>}
          </div>}
        </div>}
    </>}
    <details className="hub-disclosure"><summary>Snapshot details</summary><p>{snapshot}</p></details>
  </aside>;
}

function TextGraph({ diagram, evidence, observed, selected, select, controlId, inspect }) {
  const [open, setOpen] = useState(false);
  return <details className="hub-disclosure hub-graph-text" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Nodes and connections in text</summary>
    {open && <>
      {selected && <button type="button" onClick={inspect}>View selected node details</button>}
      <ul className="hub-node-index">{diagram.nodes.map(node => (
        <li key={node.id}>
          <button type="button" aria-pressed={selected === node.id} aria-controls={controlId}
            onClick={event => select(node.id, event.currentTarget)}>{node.name}</button>
          <span> · {typeName(node.type)}{node.disabled && ' · Disabled'}{evidence.get(node.id).failed && ' · Failed'}
            {evidence.get(node.id).completed && ' · Completed'}</span>
          {node.outgoing.map(({ index, to, title, targetPort, key }) => <p key={index}>
            Connects to {to.name}{title && ` · ${title}`}{targetPort && ` · ${targetPort}`}{observed.has(key) && ' · Transfer reported'}
          </p>)}
        </li>
      ))}</ul>
    </>}
  </details>;
}

function nearestNode(nodes, origin, [x, y]) {
  let nearest, score = Infinity;
  for (const node of nodes) {
    if (node === origin) continue;
    const dx = node.x - origin.x;
    const dy = node.y - origin.y;
    const forward = dx * x + dy * y;
    if (forward <= 0) continue;
    const across = Math.abs(dx * y - dy * x);
    const distance = forward + across * 2;
    if (distance < score) {
      score = distance;
      nearest = node;
    }
  }
  return nearest;
}

function nodeBounds(bounds, node) {
  return {
    left: Math.min(bounds.left, node.x), top: Math.min(bounds.top, node.y),
    right: Math.max(bounds.right, node.x + nodeWidth), bottom: Math.max(bounds.bottom, node.y + nodeHeight),
  };
}

function openingFrame(node, includeNeighbors) {
  const bounds = { left: node.x, top: node.y, right: node.x + nodeWidth, bottom: node.y + nodeHeight };
  if (includeNeighbors) {
    return [...node.incoming, ...node.outgoing].reduce((frame, { from, to }) =>
      nodeBounds(nodeBounds(frame, from), to), bounds);
  }
  const upstream = [node];
  const seen = new Set(upstream);
  for (let cursor = 0; cursor < upstream.length && cursor < 32; cursor++) {
    const candidate = upstream[cursor];
    const targets = [...new Set(candidate.outgoing.map(link => link.to))];
    if (targets.length > 1) {
      return targets.reduce(nodeBounds, nodeBounds(bounds, candidate));
    }
    for (const { from } of candidate.incoming) {
      if (!seen.has(from)) {
        seen.add(from);
        upstream.push(from);
      }
    }
  }
  return bounds;
}

function GraphOverview({ diagram, viewport, scale, insetX, insetY, size }) {
  const mapWidth = 144;
  const mapHeight = 76;
  const ratio = Math.min(mapWidth / diagram.width, mapHeight / diagram.height);
  const padX = (mapWidth - diagram.width * ratio) / 2;
  const padY = (mapHeight - diagram.height * ratio) / 2;
  const [offset, setOffset] = useState([0, 0]);
  const marks = useMemo(() => diagram.nodes.map(node =>
    `M${node.x} ${node.y}h${nodeWidth}v${nodeHeight}h-${nodeWidth}Z`).join(' '), [diagram]);
  const wiring = useMemo(() => diagram.edges.map(link => link.path).join(' '), [diagram]);

  useEffect(() => {
    const element = viewport.current;
    let frame = 0;
    function update() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setOffset([element.scrollLeft, element.scrollTop]));
    }
    update();
    element.addEventListener('scroll', update, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener('scroll', update);
    };
  }, [viewport]);

  function center(event) {
    if (!event.detail) {
      viewport.current.focus({ preventScroll: true });
      return;
    }
    const rect = event.currentTarget.querySelector('svg').getBoundingClientRect();
    const x = ((event.clientX - rect.left) * mapWidth / rect.width - padX) / ratio;
    const y = ((event.clientY - rect.top) * mapHeight / rect.height - padY) / ratio;
    viewport.current.scrollTo(x * scale + insetX - size.width / 2, y * scale + insetY - size.height / 2);
  }

  return <button type="button" className="hub-graph-overview"
    aria-label="Graph overview map; click to center, arrow keys to pan, Enter to focus diagram"
    title="Graph overview · click to pan" onClick={center} onKeyDown={event => {
      const direction = directions[event.key];
      if (!direction) return;
      event.preventDefault();
      viewport.current.scrollBy(direction[0] * size.width / 3, direction[1] * size.height / 3);
    }}>
    <svg aria-hidden="true" viewBox={`0 0 ${mapWidth} ${mapHeight}`}>
      <g transform={`translate(${padX} ${padY}) scale(${ratio})`}>
        <path className="hub-graph-overview-wiring" d={wiring} />
        <path className="hub-graph-overview-nodes" d={marks} />
        <rect className="hub-graph-overview-window"
          x={Math.max(0, (offset[0] - insetX) / scale)} y={Math.max(0, (offset[1] - insetY) / scale)}
          width={Math.min(diagram.width, size.width / scale)} height={Math.min(diagram.height, size.height / scale)} />
      </g>
    </svg>
  </button>;
}

function collectTrace(nodes, evidence) {
  let total = 0;
  const events = [];
  for (const [nodeIndex, node] of nodes.entries()) {
    const attempts = evidence.get(node.id).run?.attempts ?? empty;
    total += attempts.length;
    for (const attempt of attempts) {
      if (!Number.isFinite(attempt.startTime)) continue;
      events.push({ node, nodeIndex, attempt, key: JSON.stringify([node.id, attempt.index]) });
    }
  }
  const order = event => event.attempt.executionIndex ?? Infinity;
  events.sort((left, right) => left.attempt.startTime - right.attempt.startTime || order(left) - order(right) ||
    left.nodeIndex - right.nodeIndex || left.attempt.index - right.attempt.index);
  return { events, total };
}

function TraceStrip({ trace, selected, chosen, select }) {
  const { events, total } = trace;
  const origin = events[0].attempt.startTime;
  const end = events.reduce((last, { attempt }) => Math.max(last, attempt.startTime + (attempt.executionTime ?? 0)), origin);
  const span = Math.max(1, end - origin);
  const index = chosen ? events.findIndex(event => event.key === chosen) : events.findIndex(event => event.node === selected);
  const localTime = attempt => attempt.startTime - origin;
  const position = attempt => index < 0 ? 'No timed attempt selected'
    : `${index + 1} of ${events.length} · +${localTime(attempt)} ms`;

  function choose(event, next) {
    const item = events[next];
    if (item) select(item, event.currentTarget);
  }

  function choosePoint(event) {
    if (!event.detail) {
      choose(event, Math.min(events.length - 1, index + 1));
      return;
    }
    const mark = event.target.closest('[data-trace-index]');
    if (mark) {
      choose(event, Number(mark.getAttribute('data-trace-index')));
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const time = (event.clientX - rect.left) / rect.width * span;
    let nearest = 0;
    for (let cursor = 1; cursor < events.length; cursor++) {
      if (Math.abs(localTime(events[cursor].attempt) - time) < Math.abs(localTime(events[nearest].attempt) - time)) nearest = cursor;
    }
    choose(event, nearest);
  }

  return <div className="hub-graph-trace" role="group" aria-label="Recorded execution trace" data-timed-attempts={events.length}>
    <div className="hub-graph-trace-heading">
      <span><strong>Recorded trace</strong> · {events.length === total ? count(total, 'attempt') : `${events.length} of ${total} attempts timed`}</span>
      <output>{position(events[index]?.attempt)}</output>
    </div>
    <div className="hub-graph-trace-controls">
      <button type="button" className="hub-button hub-icon-button" aria-label="Previous recorded attempt"
        disabled={index <= 0} onClick={event => choose(event, index - 1)}><Icon name="back" /></button>
      <button type="button" className="hub-graph-timeline"
        aria-label={index < 0 ? 'Recorded attempt timeline' : `Recorded attempt timeline: ${events[index].node.name}, ${position(events[index].attempt)}`}
        title="Click an attempt or use the arrow keys to step" onClick={choosePoint} onKeyDown={event => {
          const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: events.length - 1 }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          choose(event, next);
        }}>
        <svg aria-hidden="true" viewBox="0 0 200 24" preserveAspectRatio="none">
          <path d="M 4 12 H 196" />
          {events.map(({ attempt, key }, eventIndex) => {
            const x = 4 + 192 * localTime(attempt) / span;
            const y = 5 + (eventIndex % 3) * 7;
            return <line key={key} data-trace-index={eventIndex} data-current={index === eventIndex}
              x1={x} y1={y} x2={Math.max(x + 1, x + 192 * (attempt.executionTime ?? 0) / span)} y2={y} />;
          })}
        </svg>
      </button>
      <button type="button" className="hub-button hub-icon-button" aria-label="Next recorded attempt"
        disabled={index >= events.length - 1} onClick={event => choose(event, index + 1)}><Icon name="arrow" /></button>
    </div>
  </div>;
}

function GraphCanvas({ graph, result, results, execution, snapshot, schedules, nativeUrl }) {
  const instance = useId();
  const inspectorId = `${instance}-inspector`;
  const viewportId = `${instance}-viewport`;
  const shortcutsId = `${instance}-shortcuts`;
  const viewport = useRef(null);
  const inspectorHeading = useRef(null);
  const selectedFrom = useRef(null);
  const nodeButtons = useRef(new Map());
  const drag = useRef(null);
  const zoomAnchor = useRef(null);
  const didFrame = useRef(false);
  const lastViewportSize = useRef(null);
  const [opened, setOpened] = useState(false);
  const [panning, setPanning] = useState(false);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState('auto');
  const [selectedId, setSelectedId] = useState(undefined);
  const [traceKey, setTraceKey] = useState(null);
  const [focusId, setFocusId] = useState(null);
  const diagram = useMemo(() => makeDiagram(graph), [graph]);
  const evidence = useMemo(() => evidenceById(diagram.nodes, result?.nodes ?? results ?? empty, result, execution),
    [diagram, result, results, execution]);
  const observed = useMemo(() => {
    const keys = new Set((result?.edges ?? empty).map(edgeKey));
    return new Set(diagram.edges.map(link => link.key).filter(key => keys.has(key)));
  }, [result, diagram]);
  const trace = useMemo(() => collectTrace(diagram.nodes, evidence), [diagram, evidence]);
  const executionView = Boolean(execution || result || results);
  const resultState = result?.state ?? (results ? 'available' : 'unavailable');
  const initial = useMemo(() => {
    const hasPreview = node => evidence.get(node.id).run?.preview?.length;
    return diagram.nodes.find(node => evidence.get(node.id).failed)
      ?? diagram.nodes.find(node => !node.outgoing.length && hasPreview(node))
      ?? diagram.nodes.findLast(hasPreview)
      ?? diagram.nodes.find(node => evidence.get(node.id).run || evidence.get(node.id).artifacts.length)
      ?? diagram.entry;
  }, [diagram, evidence]);
  const selected = selectedId === undefined ? initial : diagram.byId.get(selectedId);
  const tabStop = diagram.byId.get(focusId) ?? selected ?? diagram.entry;
  const small = diagram.nodes.length <= 3;
  const opening = useMemo(() => openingFrame(initial, small), [initial, small]);
  const canvasHeight = small ? (diagram.nodes.length > 1 ? 248 : 216) : 400;
  const fit = Math.min(1, (size.width || diagram.width) / diagram.width, (size.height || canvasHeight) / diagram.height);
  const readableFit = small || size.width >= 600 ? .78 : .9;
  const localFit = Math.min(1, (size.width - 16) / (opening.right - opening.left), (size.height - 16) / (opening.bottom - opening.top));
  const openingScale = fit >= readableFit ? fit : Math.max(readableFit, localFit);
  const scale = zoom === 'fit' ? fit : zoom === 'auto' ? openingScale : zoom;
  const paintWidth = diagram.width * scale;
  const paintHeight = diagram.height * scale;
  const insetX = Math.max(0, (size.width - paintWidth) / 2);
  const insetY = Math.max(0, (size.height - paintHeight) / 2);
  const canPan = paintWidth > size.width + 1 || paintHeight > size.height + 1;
  const hasSelectionConnections = Boolean(selected && (selected.incoming.length || selected.outgoing.length));

  useEffect(() => {
    const element = viewport.current;
    const observer = new ResizeObserver(() => setSize({ width: element.clientWidth, height: element.clientHeight }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!zoomAnchor.current) return;
    const { x, y, pixelX, pixelY } = zoomAnchor.current;
    zoomAnchor.current = null;
    viewport.current.scrollTo(x * scale + insetX - pixelX, y * scale + insetY - pixelY);
  }, [scale, insetX, insetY]);

  useLayoutEffect(() => {
    if (!size.width || didFrame.current || !selected) return;
    didFrame.current = true;
    const element = viewport.current;
    const framing = selected === initial ? opening : openingFrame(selected, small);
    const x = insetX + (framing.left + framing.right) / 2 * scale;
    const y = insetY + (framing.top + framing.bottom) / 2 * scale;
    const keepVisible = (preferred, start, extent, frame) =>
      Math.min(start - 8, Math.max(preferred, start + extent - frame + 8));
    if (canPan) element.scrollTo(
      keepVisible(x - size.width / 2, insetX + selected.x * scale, nodeWidth * scale, size.width),
      keepVisible(y - size.height / 2, insetY + selected.y * scale, nodeHeight * scale, size.height),
    );
  }, [size, selected, initial, scale, insetX, insetY, opening, canPan, small]);

  function select(id, button) {
    selectedFrom.current = button;
    setTraceKey(null);
    setSelectedId(id);
  }

  function selectAttempt(event, button) {
    const { node, key } = event;
    select(node.id, button);
    setTraceKey(key);
    revealNode(node);
  }

  function revealNode(node) {
    const canvas = viewport.current;
    const left = insetX + node.x * scale;
    const top = insetY + node.y * scale;
    const center = (start, extent, position, dimension) => {
      if (start >= position && start + extent <= position + dimension) return position;
      return start + extent / 2 - dimension / 2;
    };
    canvas.scrollTo(center(left, nodeWidth * scale, canvas.scrollLeft, size.width),
      center(top, nodeHeight * scale, canvas.scrollTop, size.height));
  }

  useLayoutEffect(() => {
    const previous=lastViewportSize.current;
    lastViewportSize.current=size;
    if (previous?.width && size.width && size.height && selected &&
        (previous.width!==size.width || previous.height!==size.height)) revealNode(selected);
  }, [size.width,size.height,selected,scale,insetX,insetY]);

  function clear(returnFocus) {
    setSelectedId(null);
    setTraceKey(null);
    if (returnFocus) {
      const source = selectedFrom.current;
      const button = nodeButtons.current.get(tabStop.id);
      if (source?.getClientRects().length) source.focus();
      else if (button?.getClientRects().length) button.focus();
      else viewport.current.closest('.hub-graph-layout').querySelector('.hub-graph-toggle')?.focus();
    }
  }

  function jumpToNode(event) {
    const node = diagram.byId.get(event.target.value);
    if (!node) return;
    select(node.id, event.currentTarget);
    setFocusId(node.id);
    if (scale >= 1) revealNode(node);
    else {
      zoomAnchor.current = {x: node.x + nodeWidth / 2, y: node.y + nodeHeight / 2,
        pixelX: size.width / 2, pixelY: size.height / 2};
      setZoom(1);
    }
  }

  function changeZoom(next) {
    const element = viewport.current;
    if (next === 'fit') {
      zoomAnchor.current = null;
      setZoom(next);
      element.scrollTo(0, 0);
      return;
    }
    if (next === scale) return;
    const centerX = selected ? (selected.x + nodeWidth / 2) * scale + insetX - element.scrollLeft : -1;
    const centerY = selected ? (selected.y + nodeHeight / 2) * scale + insetY - element.scrollTop : -1;
    const useSelection = centerX >= 0 && centerX < size.width && centerY >= 0 && centerY < size.height;
    const pixelX = useSelection ? centerX : size.width / 2;
    const pixelY = useSelection ? centerY : size.height / 2;
    zoomAnchor.current = { x: (element.scrollLeft - insetX + pixelX) / scale,
      y: (element.scrollTop - insetY + pixelY) / scale, pixelX, pixelY };
    setZoom(next);
  }

  const zoomIn = () => changeZoom(Math.min(2, scale * 1.25));
  const zoomOut = () => changeZoom(Math.max(Math.min(.25, fit), scale / 1.25));

  function keys(event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const direction = directions[event.key];
    if (direction && (event.shiftKey || event.target === viewport.current)) {
      viewport.current.scrollBy(direction[0] * 64, direction[1] * 64);
    } else if (direction || event.key === 'Home' || event.key === 'End') {
      const next = direction ? nearestNode(diagram.nodes, diagram.byId.get(focusId) ?? tabStop, direction)
        : event.key === 'Home' ? diagram.entry : diagram.nodes.at(-1);
      nodeButtons.current.get(next?.id)?.focus();
    } else if (event.key === '+' || event.key === '=') zoomIn();
    else if (event.key === '-') zoomOut();
    else if (event.key === '0') changeZoom('fit');
    else if (event.key.toLowerCase() === 'i' && selected) inspectorHeading.current?.focus();
    else return;
    event.preventDefault();
  }

  function startPan(event) {
    if (!canPan || event.button !== 0 || event.pointerType === 'touch' || event.target.closest('button')) return;
    const element = event.currentTarget;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop };
    element.setPointerCapture(event.pointerId);
    setPanning(true);
  }

  function pan(event) {
    const start = drag.current;
    if (!start || start.id !== event.pointerId) return;
    event.currentTarget.scrollTo(start.left + start.x - event.clientX, start.top + start.y - event.clientY);
  }

  function stopPan() {
    drag.current = null;
    setPanning(false);
  }

  return <div className="hub-workflow-graph" style={{ '--graph-height': `${canvasHeight}px`, '--graph-scale': scale }}
    data-spacious={!small} onKeyDown={event => {
    if (event.key !== 'Escape' || !selected) return;
    event.stopPropagation();
    clear(event.target.closest('.hub-graph-inspector') !== null);
  }}>
    <div className="hub-graph-layout" data-expanded={opened}>
      <button type="button" className="hub-button hub-graph-toggle" aria-controls={viewportId}
        aria-expanded={opened} onClick={() => setOpened(!opened)}>
        <Icon name="workflow" /> Workflow graph <Icon name="chevron" />
      </button>
      <div className="hub-graph-graphic" id={viewportId}>
        <div className="hub-graph-tools">
          <div className="hub-graph-toolbar-meta">
            <span>{count(diagram.nodes.length, 'node')} · {count(diagram.edges.length, 'connection')}</span>
            {execution?.status === 'running' && <span>Running in n8n</span>}
            {execution?.status === 'waiting' && <span>Waiting in n8n</span>}
          </div>
          <div className="hub-graph-controls" role="group" aria-label="Graph controls">
            {diagram.nodes.length > 24 && <select className="hub-node-jump" aria-label="Jump to node" value="" onChange={jumpToNode}>
              <option value="" disabled>Jump to node…</option>
              {diagram.nodes.map(node => <option key={node.id} value={node.id}>{node.name}</option>)}
            </select>}
            <button type="button" className="hub-button hub-graph-fit" onClick={() => changeZoom('fit')} title="Fit graph (0)">
              <GraphGlyph name="fit" /> Fit graph
            </button>
            <button type="button" className="hub-button hub-icon-button" aria-label="Zoom out" title="Zoom out (−)"
              onClick={zoomOut} disabled={scale <= Math.min(.25, fit)}><Icon name="minus" /></button>
            <span className="hub-graph-percentage" aria-live="polite">{Math.max(1, Math.round(scale * 100))}%</span>
            <button type="button" className="hub-button hub-icon-button" aria-label="Zoom in" title="Zoom in (+)"
              onClick={zoomIn} disabled={scale >= 2}><Icon name="plus" /></button>
          </div>
        </div>
        <div className={`hub-graph-viewport${panning ? ' is-panning' : ''}`} ref={viewport} tabIndex={-1}
          role="region" aria-label="Workflow diagram; scroll to pan" aria-describedby={shortcutsId}
          data-scrollable={canPan} onKeyDown={keys}
          onPointerDown={startPan} onPointerMove={pan} onPointerUp={stopPan} onPointerCancel={stopPan} onLostPointerCapture={stopPan}>
          <div className="hub-graph-bounds" style={{ width: paintWidth, height: paintHeight, marginLeft: insetX, marginTop: insetY }}>
            <svg aria-hidden="true" width={paintWidth} height={paintHeight}
              viewBox={`0 0 ${diagram.width} ${diagram.height}`} className="hub-graph-edges">
              <defs>{['wire', 'signal', 'transfer'].map(kind => <marker key={kind} id={`${instance}-${kind}`}
                className={`hub-graph-${kind}`} markerWidth="10" markerHeight="9" refX="9.5" refY="4.5"
                orient="auto" markerUnits="userSpaceOnUse">
                <path d="M 2 1 L 8 4.5 L 2 8" fill="none" stroke="currentColor" strokeWidth="1.5" />
              </marker>)}</defs>
              {diagram.edges.map(link => {
                const incident = link.from === selected || link.to === selected;
                const transfer = observed.has(link.key);
                const marker = incident ? 'signal' : transfer ? 'transfer' : 'wire';
                return <path key={link.index} d={link.path} data-incident={incident} data-observed={transfer}
                  fill="none" stroke="currentColor" markerEnd={`url(#${instance}-${marker})`} />;
              })}
              {scale >= .81 && <g>{diagram.edges.map(({ index, title, labelX, labelY }) => title &&
                <text key={index} x={labelX} y={labelY - 7}>{title}</text>)}</g>}
            </svg>
            {diagram.nodes.map(node => {
              const { failed, completed, active } = evidence.get(node.id);
              const nodeState = [failed && 'Failed', node.disabled && 'Disabled',
                !node.disabled && (active ?? (completed && 'Completed'))]
                .filter(Boolean).join(' · ');
              return <button key={node.id} type="button" className="hub-graph-node" aria-pressed={node === selected}
                aria-label={[node.name, typeName(node.type), nodeState].filter(Boolean).join(', ')} aria-controls={inspectorId}
                data-failed={failed} data-disabled={node.disabled} data-completed={completed} data-active={Boolean(active)}
                ref={button => { if (button) nodeButtons.current.set(node.id, button); else nodeButtons.current.delete(node.id); }}
                tabIndex={node === tabStop ? 0 : -1} onFocus={() => setFocusId(node.id)}
                onClick={event => select(node.id, event.currentTarget)}
                style={{ left: node.x * scale, top: node.y * scale, width: nodeWidth, height: nodeHeight, transform: `scale(${scale})` }}>
                <span className="hub-graph-node-icon"><GraphGlyph name={glyph(node.type)} /></span>
                <span className="hub-graph-node-label">
                  <strong title={node.name}>{node.name}</strong>
                  <small>{nodeState || typeName(node.type)}</small>
                </span>
                {[...node.inputs.keys()].map(key => <i key={key} aria-hidden="true" className="hub-graph-port is-input"
                  style={{ top: portOffset(node.inputs, key) }} />)}
                {[...node.outputs.keys()].map(key => <i key={key} aria-hidden="true" className="hub-graph-port is-output"
                  style={{ top: portOffset(node.outputs, key) }} />)}
              </button>;
            })}
          </div>
        </div>
        <div className="hub-graph-caption" data-selection={hasSelectionConnections}>
          <span id={shortcutsId} className="hub-graph-screen-reader">Arrow keys move between nodes, Enter or Space selects,
            Shift plus arrow keys pans, plus and minus zoom, zero fits, I opens node details, and Escape clears the selection.</span>
          <div className="hub-graph-key">
            <span className="hub-graph-selection-key"><i aria-hidden="true" /> {hasSelectionConnections
              ? 'Selected connections' : 'Workflow connections'}</span>
            {observed.size > 0 && <span className="hub-graph-transfer-key"><i aria-hidden="true" /> Transfer reported</span>}
          </div>
          {canPan && <span className="hub-graph-locator">Scroll or drag to pan</span>}
        </div>
        {(trace.events.length > 0 || canPan && size.width > 0) && <div className="hub-graph-dock">
          {trace.events.length > 0 && <TraceStrip trace={trace} selected={selected} chosen={traceKey} select={selectAttempt} />}
          {canPan && size.width > 0 && <GraphOverview diagram={diagram} viewport={viewport} size={size}
            scale={scale} insetX={insetX} insetY={insetY} />}
        </div>}
      </div>
      <NodeInspector node={selected} evidence={evidence.get(selected?.id)} snapshot={snapshot} executionView={executionView} nativeUrl={nativeUrl}
        resultState={resultState} partial={result?.evidenceState === 'partial'} currentStatus={execution?.status}
        chosenAttempt={trace.events.find(event => event.key === traceKey && event.node === selected)?.attempt}
        observed={observed} schedules={schedules} heading={inspectorHeading} close={() => clear(true)} controlId={inspectorId} />
    </div>
    <TextGraph diagram={diagram} evidence={evidence} observed={observed} selected={selected?.id} select={select} controlId={inspectorId}
      inspect={() => inspectorHeading.current?.focus()} />
    <div className="hub-graph-screen-reader" role="status">{selected ? `${selected.name} selected` : 'Node selection cleared'}</div>
  </div>;
}

export default function WorkflowGraph({ graph, graphSource, results, result, execution, versionId, snapshotLabel, snapshotKey, schedules, url }) {
  if (!graph) {
    const native = safeLink(url);
    return <p className="hub-muted">This graph isn’t available from n8n.
      {native && <> <a href={native} target="_blank" rel="noreferrer">Open in n8n</a></>}</p>;
  }
  if (!graph.nodes.length) return <p className="hub-muted">No nodes were returned for this graph.</p>;
  if (graphSource && graphSource !== 'execution') result = results = execution = undefined;
  const executionView = Boolean(execution || result || results);
  const snapshot = execution
    ? `Execution ${execution.id}${execution.versionId ? ` · Version ${execution.versionId}` : ''}`
    : executionView ? 'Execution graph'
      : versionId ? `${snapshotLabel && snapshotLabel !== 'Version' ? `${snapshotLabel} · ` : ''}Version ${versionId}`
        : snapshotLabel ?? 'Current graph';
  const key = snapshotKey ?? (execution ? `${execution.workflowId ?? ''}:${execution.id}:${execution.versionId ?? ''}` : snapshot);
  return <GraphCanvas key={key} graph={graph} results={results} result={result} execution={execution}
    schedules={schedules} snapshot={snapshot} nativeUrl={safeLink(url)} />;
}
