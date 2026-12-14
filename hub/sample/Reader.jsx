import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../ui/hub.css';
import '../ui/automations.css';
import Workflows from '../ui/Workflows.jsx';
import Icon from '../ui/Icon.jsx';
import { automationLink } from '../ui/routes.mjs';
import { sampleRoute } from './service.mjs';
import '../ui/visualizer.css';
import '../ui/themes.css';
import './reader.css';

// Only the recording is bundled. Even hand-edited fragments select among
// these workflows and never establish a connection.
async function read(path, { method = 'GET' } = {}) {
  const response = sampleRoute({ method, path: path.replace(/^\/api\/n8n/, '/api/sample/n8n') });
  if (!response) throw new Error('No such record in this capture.');
  return response;
}

const inventory = sampleRoute({ method: 'GET', path: '/api/sample/n8n' });
const { workflows, defaultWorkflowId, defaultExecutionId } = inventory;
const resource = { data: inventory };
function firstRun(flow) {
  return flow.id === defaultWorkflowId ? defaultExecutionId : flow.latestExecution?.id;
}

const examples = {
  'sample-dispatch': ['Dispatch', 'Both runs succeeded. Compare them to see which one held the batch.'],
  'sample-shelf': ['Shelf', 'Follow the two branches to see which aisles needed stock.'],
  'sample-ledger': ['Ledger', 'Inspect the failed step to find the transfer imbalance.'],
};

function Reader() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const change = () => setHash(location.hash);
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  const route = new URLSearchParams(hash.split('?')[1]);
  const flow = workflows.find(row => row.id === route.get('workflow')) ??
    workflows.find(row => row.id === defaultWorkflowId);
  const explicit = route.get('workflow') === flow.id;
  const executionId = explicit ? route.get('execution') : defaultExecutionId;
  const versionId = explicit ? route.get('version') : null;
  return <div className="recording hub-auto">
    <header>
      <strong className="hub-brand"><Icon name="hub" /> Automation Hub</strong>
      <span>Offline · Synthetic data · Read only</span>
    </header>
    <nav aria-label="Recorded workflows">
      <p>Warehouse workflows</p>
      {workflows.map(row =>
        <a key={row.id} aria-label={row.name} aria-current={flow === row ? 'page' : undefined}
          href={automationLink(null, { source: 'sample', workflow: row.id, execution: firstRun(row) })}>
          <Icon name="workflow" />
          <span>{row.name}</span><span>{examples[row.id]?.[0] ?? row.name}</span>
        </a>)}
    </nav>
    <aside>
      <strong>Recorded in n8n</strong>
      <p>Inspect the saved runs without starting a workflow or connecting an account.</p>
      {executionId && <p>{examples[flow.id]?.[1]}</p>}
    </aside>
    <main className="hub-content">
      <Workflows api={read} resource={resource} sample workflowId={flow.id} workflowName={flow.name}
        executionId={executionId} versionId={versionId} />
    </main>
  </div>;
}

createRoot(document.getElementById('root')).render(<Reader />);
