import React, { useRef, useState } from 'react';
import ApplySettings from './ApplySettings.jsx';
import { readScopes } from './scopes.mjs';
import { useRestartStatus } from './useRestartStatus.mjs';

export default function ManagedKey({ api, remote = false, publication = false }) {
  const path = publication ? '/api/connect/publication' : '/api/connect/status';
  const savePath = publication ? path : '/api/connect/save';
  const field = publication ? 'publicationKey' : 'readKey';
  const name = publication ? 'publication key' : 'read key';
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const restart = useRestartStatus(api, path, state, setState);
  const replace = state?.state === 'configured' && state.canReplace;
  const ready = replace || (publication && state?.state === 'ready');

  async function checkOrSave(event) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    const input = event.currentTarget.elements?.namedItem(field);
    try {
      if (!input) {
        setState(await api(path));
        return;
      }
      const body = { revision: state.revision, [field]: input.value.trim(), ...(replace && { replace: true }) };
      input.value = '';
      const receipt = await api(savePath, { method: 'POST', body });
      setState(receipt);
      if (receipt.state === 'configured') setError('This key is already in use. No settings changed.');
    } catch (failure) {
      setState(null);
      setError(failure.message || 'Check the connection again before retrying.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <details className="hub-connect-details" onToggle={event => {
    if (!event.currentTarget.open && !pending.current && state?.state !== 'restart_required') {
      setState(null);
      setError('');
    }
  }}>
    <summary>{publication ? 'Set up the publication connection' : 'Replace the n8n read key'}</summary>
    {publication ? <p>Studio scopes are <code>workflow:create, workflow:read, workflow:activate, workflow:deactivate, execution:list, execution:read</code>. Add <code>credential:read</code> to verify workflow credential references. Add <code>execution:stop</code> only for delegated Stop. Keep the separate observer key read-only.</p>
      : <p>Use a separate key with exactly these permissions. <code>{readScopes.join(', ')}</code></p>}
    {error && <p role="alert">{error}</p>}
    {state?.state === 'restart_required' ? <>
      <p role="status">{publication ? 'Studio' : 'Read key'} settings saved. <ApplySettings remote={remote} /></p>
      <button type="button" className="hub-button" disabled={restart.loading} onClick={restart.refresh}>Check saved settings</button>
    </> : ready ? <form className="hub-connect-form" onSubmit={checkOrSave}>
      <p>Use a separate key from <a href={state.editorUrl + '/settings/api'} target="_blank" rel="noopener noreferrer">n8n API settings</a>.
        {replace && ' Verify the new connection after restarting the Hub, then revoke the old key in n8n.'}</p>
      <label className="hub-connect-field"><strong>n8n API {name}</strong>
        <input name={field} type="password" required maxLength={8192} autoComplete="new-password" spellCheck={false} disabled={busy} />
      </label>
      <footer>
        <button className="hub-button hub-button-primary" disabled={busy}>{busy ? 'Verifying…' : replace
          ? 'Verify and replace ' + name : 'Verify and save Studio key'}</button>
        <button className="hub-button" type="button" disabled={busy} onClick={() => { setState(null); setError(''); }}>Cancel</button>
      </footer>
    </form> : <>
      {state?.state === 'configured' && <p>{publication ? 'The publication target is already configured.' : 'The read key is already configured.'} Check the running engine and private settings before changing its key.</p>}
      {state?.state === 'unavailable' && <p>Start the managed n8n engine {remote ? 'on the server' : 'in Docker Desktop'} and check again.</p>}
      {state?.state === 'ready' && <p>Connect the library with a read key first.</p>}
      <button type="button" className="hub-button" disabled={busy} onClick={checkOrSave}>
        {busy ? 'Checking…' : publication ? 'Check publication connection' : 'Check read connection'}
      </button>
    </>}
  </details>;
}
