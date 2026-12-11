import ApplySettings from './ApplySettings.jsx';
import React, { useRef, useState } from 'react';
import { useRestartStatus } from './useRestartStatus.mjs';

const path = '/api/connect/publication';

export default function PublicationKey({ api, remote = false }) {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState('');
  const restart = useRestartStatus(api, path, state, setState);
  async function checkOrSave(event) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    const form = event.currentTarget;
    const input = form.elements?.namedItem('publicationKey');
    try {
      const options = input ? { method: 'POST', body: { revision: state.revision, publicationKey: input.value.trim() } } : undefined;
      setState(await api(path, options));
    } catch (failure) {
      setState(null);
      setError(failure.message || 'Check the managed engine and try again.');
    } finally {
      if (input) input.value = '';
      pending.current = false;
      setBusy(false);
    }
  }
  return <details className="hub-connect-details">
    <summary>Set up the publication connection</summary>
    <p>Studio scopes are <code>workflow:create, workflow:read, workflow:activate, workflow:deactivate, execution:list, execution:read</code>. Add <code>credential:read</code> to verify workflow credential references.</p>
    {error && <p role="alert">{error}</p>}
    {state?.state === 'ready' ? <form className="hub-connect-form" onSubmit={checkOrSave}>
      <p>Use a separate key from <a href={`${state.editorUrl}/settings/api`} target="_blank" rel="noopener noreferrer">n8n API settings</a>. If your existing key has the Studio scopes, paste its full value here.</p>

      <label className="hub-connect-field"><strong>n8n API publication key</strong>
        <input name="publicationKey" type="password" required maxLength={8192} autoComplete="new-password" spellCheck={false} />
      </label>
      <footer><button className="hub-button hub-button-primary" disabled={busy}>{busy ? 'Verifying…' : 'Verify and save Studio key'}</button></footer>
    </form> : <>
      {state?.state === 'configured' && <p>The publication target is already configured. Use Check authoring setup to verify access.</p>}
      {state?.state === 'restart_required' && <p role="status">Studio settings saved. <ApplySettings remote={remote} /> Then check authoring setup.</p>}
      {state?.state === 'unavailable' && <p>Start the managed n8n engine {remote ? 'on the server' : 'in Docker Desktop'} and check again. Studio verifies the engine image and its persistent volume before accepting a key.</p>}
      {state?.state === 'restart_required'
        ? <button type="button" className="hub-button" disabled={restart.loading} onClick={restart.refresh}>Check saved settings</button>
        : <button type="button" className="hub-button" disabled={busy} onClick={checkOrSave}>{busy ? 'Checking…' : 'Check publication connection'}</button>}
    </>}
  </details>;
}
