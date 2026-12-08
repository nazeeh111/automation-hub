import React, { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import { Status } from './AutomationParts.jsx';

const nodeWidth = 152;
const nodeHeight = 60;
const padding = 24;
const maxViewportHeight = 360;

function typeName(type = '') {
  return type.split('.').at(-1).replace(/([a-z])([A-Z])/g, '$1 $2');
}

function layout(nodes) {
  const placed = nodes.map((node, index) => ({
    ...node,
    x: Number.isFinite(node.position?.[0]) ? node.position[0] : (index % 4) * 220,
    y: Number.isFinite(node.position?.[1]) ? node.position[1] : Math.floor(index / 4) * 112,
  }));
  const left = Math.min(...placed.map(node => node.x));
  const top = Math.min(...placed.map(node => node.y));
  const width = Math.max(...placed.map(node => node.x)) - left + nodeWidth + padding * 2;
  const height = Math.max(...placed.map(node => node.y)) - top + nodeHeight + padding * 2;
  return {
    width, height,
    nodes: placed.map(node => ({ ...node, x: node.x - left + padding, y: node.y - top + padding })),
  };
}

function edgePath(source, target) {
  const sourceY = source.y + nodeHeight / 2;
  const targetY = target.y + nodeHeight / 2;
  if (source === target) {
    const x = source.x + nodeWidth;
    return `M${x} ${sourceY} C${x + 22} ${sourceY} ${x + 22} ${source.y - 14} ${x - 18} ${source.y + 1}`;
  }
  const forward = target.x >= source.x;
  const start = source.x + (forward ? nodeWidth : 0);
  const stop = target.x + (forward ? 0 : nodeWidth);
  const bend = Math.max(20, Math.abs(stop - start) * 0.45) * (forward ? 1 : -1);
  return `M${start} ${sourceY} C${start + bend} ${sourceY} ${stop - bend} ${targetY} ${stop} ${targetY}`;
}

function GraphCanvas({ nodes, edges, results }) {
  const viewport = useRef(null);
  const drag = useRef(null);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [panning, setPanning] = useState(false);
  const diagram = layout(nodes);
  const byId = new Map(diagram.nodes.map(node => [node.id, node]));
  const runs = new Map(results?.map(node => [node.name, node]));
  const fit = Math.min(1, (width || diagram.width) / diagram.width, maxViewportHeight / diagram.height);
  const scale = zoom === 'fit' ? fit : zoom;

  useEffect(() => {
    const element = viewport.current;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  function pan(event) {
    if (event.button !== 0 || event.pointerType === 'touch' || event.target === event.currentTarget) return;
    const element = event.currentTarget;
    drag.current = { x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop };
    element.setPointerCapture(event.pointerId);
    setPanning(true);
  }

  function move(event) {
    const start = drag.current;
    if (start) event.currentTarget.scrollTo(start.left + start.x - event.clientX, start.top + start.y - event.clientY);
  }

  function stop() {
    drag.current = null;
    setPanning(false);
  }

  function adjust(amount) {
    setZoom(Math.min(1.75, Math.max(.25, Math.round((scale + amount) * 20) / 20)));
  }

  return <>
    <div className="hub-graph-tools">
      <span>{nodes.length} {nodes.length === 1 ? 'node' : 'nodes'} · {edges.length} {edges.length === 1 ? 'connection' : 'connections'}</span>
      <div className="hub-actions" aria-label="Graph controls" role="group">
        <button type="button" className="hub-button" onClick={() => {
          setZoom('fit');
          viewport.current.scrollTo(0, 0);
        }}>Fit graph</button>
        <button type="button" className="hub-button hub-icon-button" aria-label="Zoom out" onClick={() => adjust(-.2)} disabled={scale <= .25}>
          <Icon name="minus" />
        </button>
        <span className="hub-graph-percentage" aria-live="polite">{Math.round(scale * 100)}%</span>
        <button type="button" className="hub-button hub-icon-button" aria-label="Zoom in" onClick={() => adjust(.2)} disabled={scale >= 1.75}>
          <Icon name="plus" />
        </button>
      </div>
    </div>
    <div className={`hub-graph-viewport${panning ? ' is-panning' : ''}`} ref={viewport} tabIndex={0}
      role="region" aria-label="Workflow diagram; scroll to pan"
      style={{ height: Math.min(maxViewportHeight, Math.max(124, Math.ceil(diagram.height * scale) + 20)) }}
      onPointerDown={pan} onPointerMove={move} onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={stop}>
      <div className="hub-graph-bounds" style={{ width: diagram.width * scale, height: diagram.height * scale }} aria-hidden="true">
        <div className="hub-graph-drawing" style={{ width: diagram.width, height: diagram.height, transform: `scale(${scale})` }}>
          <svg width={diagram.width} height={diagram.height} className="hub-graph-edges">
            <defs><marker id="hub-graph-tip" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse">
              <path d="M 1 1 L 7 4 L 1 7" fill="none" stroke="currentColor" />
            </marker></defs>
            {edges.map((edge, index) => {
              const from = byId.get(edge.source);
              const to = byId.get(edge.target);
              return from && to && <path key={index} d={edgePath(from, to)} fill="none" stroke="currentColor" markerEnd="url(#hub-graph-tip)" />;
            })}
          </svg>
          {diagram.nodes.map(node => (
            <div key={node.id} className="hub-graph-node" style={{ left: node.x, top: node.y, width: nodeWidth, height: nodeHeight }}
              data-state={node.disabled ? 'disabled' : runs.get(node.name)?.failed ? 'failed' : runs.has(node.name) ? 'ran' : undefined}>
              <strong title={node.name}>{node.name}</strong>
              <small>{node.disabled ? 'Disabled' : typeName(node.type)}</small>
            </div>
          ))}
        </div>
      </div>
    </div>
    <details className="hub-disclosure">
      <summary>Nodes and connections in text</summary>
      <ul className="hub-node-index">{diagram.nodes.map(node => {
        const outgoing = edges.filter(edge => edge.source === node.id).map(edge => byId.get(edge.target)?.name).filter(Boolean);
        const run = runs.get(node.name);
        return <li key={node.id}><strong>{node.name}</strong> <span className="hub-muted">· {typeName(node.type)}</span>
          {node.disabled ? <Status value="disabled" /> : run && <Status value={run.failed ? 'failed' : 'completed'} />}
          {outgoing.length > 0 && <p className="hub-muted">Connects to {outgoing.join(', ')}</p>}
        </li>;
      })}</ul>
    </details>
  </>;
}

export default function WorkflowGraph({ graph, results }) {
  if (!graph) return <p className="hub-muted">This graph isn’t available from n8n.</p>;
  if (!graph.nodes.length) return <p className="hub-muted">No nodes were returned for this graph.</p>;
  return <GraphCanvas nodes={graph.nodes} edges={graph.edges} results={results} />;
}
