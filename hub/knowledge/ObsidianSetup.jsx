import React, { useState } from 'react';
import { Failure, Loading, Timestamp, useResource } from '../ui/AutomationParts.jsx';

function ProjectNote({ api, id }) {
  const url = '/api/knowledge/' + id;
  const { data, error, loading, refresh } = useResource(api, url);

  return <>
    {loading ? <Loading>Reading the approved note…</Loading>
      : error ? <Failure error={error} retry={refresh} />
        : data && <>
          <p><strong>{data.scope}</strong> · Generation {data.generation} · Read <Timestamp value={data.observedAt} /></p>
          {data.provenance.source_revision && <p>Source revision <code>{data.provenance.source_revision}</code></p>}
          <details className="hub-connect-details">
            <summary>Read {data.note}</summary>
            <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{data.body}</pre>
          </details>
          <button type="button" className="hub-button" onClick={refresh}>Refresh note</button>
        </>}
  </>;
}

function ApprovedNotes({ api }) {
  const { data, error, loading, refresh } = useResource(api, '/api/knowledge');
  const [selected, setSelected] = useState('');
  if (loading) return <Loading>Checking approved notes…</Loading>;
  if (error) return <Failure error={error} retry={refresh} />;
  if (!data?.projects.length) return <p>Set up <code>obsidian-policy.json</code> in the private Hub data folder. See <code>docs/obsidian.md</code>.</p>;

  return <>
    <label>Project <select value={selected} onChange={event => setSelected(event.target.value)}>
      <option value="">Choose a project</option>
      {data.projects.map(project => <option key={project.noteId} value={project.noteId}>{project.label}</option>)}
    </select></label>
    {selected && <ProjectNote key={selected} api={api} id={selected} />}
    <p>Record sourced decisions through the local Stack+ writer. See <code>docs/obsidian.md</code>.</p>
  </>;
}

export default function ObsidianSetup({ api }) {
  const [open, setOpen] = useState(false);
  return <details className="hub-connect" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Obsidian</summary>
    {open && <ApprovedNotes api={api} />}
  </details>;
}
