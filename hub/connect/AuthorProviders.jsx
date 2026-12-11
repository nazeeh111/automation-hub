import React, { useRef, useState } from 'react';
import { Failure, Loading, useResource } from '../ui/AutomationParts.jsx';
import Icon from '../ui/Icon.jsx';
import { automationLink } from '../ui/routes.mjs';

const route = '/api/connect/author-providers';
const clientPattern = '[a-z][a-z0-9-]{0,47}';

function ClientSetup({ client, origin, busy, revoke }) {
  const command = client.conventionalToken
    ? `HUB_AUTHOR_ORIGIN=${origin} node "$HOME/Applications/Automation Hub Next.app/Contents/Resources/hub/author-client.mjs" ${client.id} list`
    : `HUB_AUTHOR_ORIGIN=${origin} HUB_AUTHOR_TOKEN_FILE=/path/to/author.token node "$HOME/Applications/Automation Hub Next.app/Contents/Resources/hub/author-client.mjs" ${client.id} list`;
  const [notice, setNotice] = useState('');
  const commandField = useRef(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setNotice('Command copied.');
    } catch {
      commandField.current?.select();
      setNotice('Command selected. Use your system copy shortcut.');
    }
  }

  return <details className="hub-connect-details">
    <summary>{client.id} · Enrolled · {client.workflowCount} workflow {client.workflowCount === 1 ? 'grant' : 'grants'}</summary>
    <p>{client.conventionalToken
      ? <>The local token stays in <code>~/Library/Application Support/Automation Hub Authors/{client.id}.token</code>.</>
      : 'This enrollment does not have a matching token in the standard folder. Set HUB_AUTHOR_TOKEN_FILE to its existing private file.'}</p>
    <label className="hub-connect-field hub-author-command">Local client check
      <textarea ref={commandField} rows={4} readOnly value={command} />
    </label>
    <button type="button" className="hub-button" onClick={copy}>Copy client command</button>
    <p>Run this check on the Hub host. The same client supports <code>create</code>, <code>inspect</code>, <code>draft</code>, <code>test</code>, and <code>monitor</code>. Use the CLI’s <code>--help</code> for command options.</p>
    {notice && <p className="hub-muted" role="status">{notice}</p>}
    <details className="hub-connect-details">
      <summary>Revoke author client</summary>
      <p>Revoke {client.id}’s credential and workflow grants. Its saved requests and evidence stay in Studio.</p>
      <button type="button" className="hub-button hub-button-danger" disabled={busy} onClick={() => revoke(client)}>
        Confirm revocation of {client.id}
      </button>
    </details>
  </details>;
}

export default function AuthorProviders({ api, workflows, instanceId }) {
  const [open, setOpen] = useState(false);
  const [id, setId] = useState('');
  const [workflowId, setWorkflowId] = useState('');
  const [saved, setSaved] = useState(null);
  const [failure, setFailure] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const { data, error, loading, refresh } = useResource(api, open ? route : null);
  const state = saved ?? data;
  const selected = workflows.find(workflow => workflow.id === workflowId);

  async function change(method, body) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailure('');
    setMessage('');
    try {
      const receipt = await api(route, { method, body });
      setSaved(receipt);
      if (method === 'POST') {
        setMessage(`Enrolled ${body.id}. Its local author token is ready.`);
        setId('');
      } else {
        setMessage(`Revoked ${body.id}. Its requests remain in Studio.${receipt.revoked?.tokenFileRetained
          ? ' Move the old token file before enrolling this name again.' : ''}`);
      }
    } catch (reason) {
      setFailure(reason.message);
      setSaved(null);
      await refresh();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <section className="hub-connect" aria-label="Author clients">
    <div className="hub-connect-heading">
      <span className="hub-connect-mark"><Icon name="settings" /></span>
      <div><h2>Author clients</h2><p>Connect a local client to submit and test drafts for <a href={automationLink('authoring')}>Studio review</a>. Reporting uses a separate read-only connection.</p></div>
    </div>
    <details className="hub-connect-details" onToggle={event => {
      setOpen(event.currentTarget.open);
      if (!event.currentTarget.open) setSaved(null);
    }}>
      <summary>Manage author clients</summary>
      {open && <>
        {error && <Failure error={error} retry={refresh} />}
        {failure && <Failure error={failure} />}
        {message && <p className="hub-notice" role="status">{message}</p>}
        {loading && !state && <Loading>Checking author clients…</Loading>}
        {state?.clients.length === 0 && <p>No author clients enrolled.</p>}
        {state?.clients.map(client => <ClientSetup key={`${client.id}:${client.revision}`} client={client} origin={state.origin}
          busy={busy} revoke={row => change('DELETE', { id: row.id, expectedRevision: row.revision })} />)}
        {state && <form onSubmit={event => { event.preventDefault(); change('POST', { id }); }} className="hub-detail-stack">
          <label className="hub-connect-field">Client name
            <input value={id} onChange={event => setId(event.target.value)} required pattern={clientPattern}
              maxLength={48} placeholder="my-author-client" autoComplete="off" />
          </label>
          <button className="hub-button hub-button-primary" disabled={busy || !id}>Enroll author client</button>
        </form>}
        {instanceId && workflows.length > 0 ? <div className="hub-actions">
          <label className="hub-connect-field">Grant access to an existing workflow
            <select value={workflowId} onChange={event => setWorkflowId(event.target.value)}>
              <option value="">Choose a workflow</option>
              {workflows.map(workflow => <option key={workflow.id} value={workflow.id}>{workflow.name}</option>)}
            </select>
          </label>
          {selected && <a className="hub-button" href={automationLink(null, {
            workflow: selected.id, instance: instanceId, providerAccess: '1',
          })}>Open provider access</a>}
        </div> : <p>Connect n8n to grant access to specific workflows from their Provider access controls.</p>}
      </>}
    </details>
  </section>;
}
