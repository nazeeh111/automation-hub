import ApplySettings from './ApplySettings.jsx';
import React, { useEffect, useRef, useState } from 'react';
import Icon from '../ui/Icon.jsx';
import { Failure, Loading, useResource } from '../ui/AutomationParts.jsx';
import { useRestartStatus } from './useRestartStatus.mjs';

const path = '/api/connect/mcp';
const help = {
  observer_required: 'Verify and save the n8n library read key first.',
  observer_mismatch: 'Set up MCP in the connected n8n workspace. This form is for the managed n8n instance.',
  unavailable: 'Start the verified managed n8n engine and check again.',
  external: 'The Hub process already has an MCP token supplied by its environment.',
};

export default function McpConnection({ api, onConfigured, remote = false }) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(null);
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const pending = useRef(false);
  const { data, loading, error, refresh } = useResource(api, open ? path : null);
  const status = saved ?? data;
  const restart = useRestartStatus(api, path, open ? status : null, setSaved);

  useEffect(() => {
    if (saved?.state === 'configured') onConfigured?.();
  }, [saved?.state, onConfigured]);

  async function submit(event) {
    event.preventDefault();
    if (pending.current) return;
    const form = event.currentTarget;
    const token = new FormData(form).get('mcpToken').trim();
    pending.current = true;
    setBusy(true);
    setFailure('');
    try {
      setSaved(await api(path, { method: 'POST', body: { revision: status.revision, mcpToken: token } }));
      setReplace(false);
    } catch (reason) {
      setFailure(reason.message);
      if (!reason.code || reason.code === 'connect_stale') {
        setSaved(null);
        setReplace(false);
        await refresh();
      }
    } finally {
      form.reset();
      pending.current = false;
      setBusy(false);
    }
  }

  return <details className="hub-connect-details" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Set up native n8n MCP</summary>
    {open && <>
      <p>The Hub verifies this connection by listing tools. Run requires enabled Hub controls, an exposed workflow with a compatible trigger, and your confirmation.</p>
      <p>Direct MCP clients use the n8n account’s permissions and workflow exposure, independently of Hub author grants. An owner token can authorize editing and publishing in native clients. Token-based clients are absent from n8n’s Connected clients list. Rotate the token in n8n to revoke it for every client sharing that token.</p>
      {failure && <Failure error={failure} />}
      {error && <Failure error="The Hub couldn’t check native MCP setup." retry={refresh} />}
      {loading && <Loading>Checking the managed MCP connection…</Loading>}
      {status?.state === 'restart_required' && <div className="hub-connect-note" role="status">
        <p>MCP token saved. <ApplySettings remote={remote} /></p>
        <button type="button" className="hub-button" onClick={restart.refresh} disabled={restart.loading}>Check saved MCP settings</button>
      </div>}
      {status?.state === 'configured' && !replace && <>
        <p>A native MCP token is configured. See Native MCP above for the observed connection status.</p>
        {status.canReplace ? <button type="button" className="hub-button" onClick={() => {
          setSaved(null);
          setReplace(true);
          void refresh();
        }}>Replace MCP token</button> : <p>Check the managed engine and private settings to change this token.</p>}
      </>}
      {(status?.state === 'ready' || (status?.state === 'configured' && replace && status.canReplace)) && <form className="hub-connect-form" onSubmit={submit}>
        <p>Open <a href={`${status.editorUrl}/settings/mcp`} target="_blank" rel="noopener noreferrer">n8n Instance-level MCP settings</a>. Enable access, choose <strong>Connect → API key</strong>, and copy the access token.</p>
        <label className="hub-connect-field"><strong>n8n MCP access token</strong>
          <input name="mcpToken" type="password" required maxLength={8192} autoComplete="new-password" spellCheck={false} />
        </label>
        <footer>
          <button className="hub-button hub-button-primary" disabled={busy || loading}>{busy ? 'Verifying…' : 'Verify and save MCP token'}</button>
          {replace && <button type="button" className="hub-button" disabled={busy} onClick={() => setReplace(false)}>Cancel</button>}
        </footer>
      </form>}
      {help[status?.state] && <p>{help[status.state]}</p>}
      {status?.state && ['observer_required', 'observer_mismatch', 'unavailable'].includes(status.state) &&
        <button type="button" className="hub-button" disabled={loading} onClick={refresh}><Icon name="refresh"/> Check MCP setup again</button>}
    </>}
  </details>;
}
