import ApplySettings from './ApplySettings.jsx';
import React, { useEffect, useId, useRef, useState } from 'react';
import Icon from '../ui/Icon.jsx';
import { readScopes } from './scopes.mjs';
import { useRestartStatus } from './useRestartStatus.mjs';
import './connect.css';

const saveErrors = {
  connect_credentials: 'Paste a separate n8n read key, without spaces or surrounding text.',
  connect_read_key: 'n8n didn’t accept the read key. Check that it came from this editor and hasn’t expired.',
  connect_read_scopes: 'The read key needs exactly the four permissions shown below its field.',
  publication_separate_key: 'The same key is configured for publication. Create a separate read-only key for the library.',
  connect_stale: 'The setup changed. Check again before saving.',
  connect_configured: 'The Hub already has n8n settings. Check again to see the current state.',
  connect_engine_unavailable: 'Start the managed n8n instance and check again.',
  connect_private_settings: 'The Hub settings file must be private. See Advanced setup.',
  connect_save_failed: 'The Hub couldn’t save the connection. Check that its private data folder is writable.',
  connect_api_unavailable: 'The managed n8n Public API couldn’t complete verification. Check that the editor is ready and try again.',
};

function ReadKeyField() {
  const id = useId();
  return <div className="hub-connect-field">
    <label htmlFor={id}><strong>n8n API read key</strong></label>
    <input id={id} name="readKey" type="password" required spellCheck={false}
      autoCapitalize="none" autoComplete="new-password" aria-describedby={`${id}-hint`} maxLength={8192} />
    <span id={`${id}-hint`}>Select only {readScopes.map((scope, index) => <React.Fragment key={scope}>
      {index === 0 ? '' : index === readScopes.length - 1 ? ' and ' : ', '}
      <code>{scope}</code>
    </React.Fragment>)}.</span>
  </div>;
}

function Restart({ check, checking }) {
  return <div className="hub-connect-note" role="status">
    <h4>Settings saved. Restart the Hub to connect.</h4>
    <p><ApplySettings /> You can save Studio and MCP credentials before applying all settings together.</p>
    <button className="hub-button" type="button" disabled={checking} onClick={check}>Check saved settings</button>
    <details><summary>Restart from a checkout</summary><pre><code>{'bash mac/hub stop\nbash mac/hub open'}</code></pre></details>
  </div>;
}

function Advanced() {
  return <details className="hub-connect-details">
    <summary>Advanced setup</summary>
    <p>To start this Hub’s managed instance, open Docker Desktop, then run this from the Hub checkout:</p>
    <pre><code>docker compose -p automation-hub-engine-local -f engine/compose.yaml up -d --wait</code></pre>
    <p>For an operator-managed engine or to change an existing connection, edit your private Hub data folder’s <code>service.env</code> (mode <code>0600</code>). The sample settings are in <code>engine/service.env.example</code>. Restart the Hub after editing.</p>
  </details>;
}

export default function ConnectN8n({ api, onConnected, onConfigured, remote = false }) {
  const heading = useId();
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [checking, setChecking] = useState(true);
  const [saving, setSaving] = useState(false);
  const pendingCheck = useRef(null);
  const savePending = useRef(false);
  const restart = useRestartStatus(api, '/api/connect/status', status, setStatus);

  useEffect(() => {
    if (status?.state === 'configured') onConfigured?.();
  }, [status?.state, onConfigured]);

  async function check() {
    pendingCheck.current?.abort();
    const request = new AbortController();
    pendingCheck.current = request;
    setChecking(true);
    setError(null);
    try {
      const result = await api('/api/connect/status', { signal: request.signal });
      if (!request.signal.aborted) setStatus(result);
    } catch (failure) {
      if (!request.signal.aborted) {
        setStatus(null);
        setError(saveErrors[failure.code] ?? 'The Hub couldn’t check the local engine. Try again.');
      }
    } finally {
      if (!request.signal.aborted) setChecking(false);
    }
  }

  useEffect(() => {
    void check();
    return () => pendingCheck.current?.abort();
  }, [api]);

  async function save(event) {
    event.preventDefault();
    if (savePending.current) return;
    const form = event.currentTarget;
    const body = { revision: status.revision, readKey: new FormData(form).get('readKey').trim() };
    savePending.current = true;
    setSaving(true);
    setError(null);
    let receipt;
    try {
      receipt = await api('/api/connect/save', { method: 'POST', body });
    } catch (failure) {
      setError(failure.code === 'connect_read_scopes' && failure.message
        ? failure.message : saveErrors[failure.code] ?? 'The Hub couldn’t confirm the save. Check again before retrying.');
      // A response may have been lost after commit. Require a fresh status
      // check instead of inviting a blind retry in that case.
      if (!saveErrors[failure.code] || ['connect_stale', 'connect_configured'].includes(failure.code)) setStatus(null);
    } finally {
      savePending.current = false;
      setSaving(false);
    }
    form.reset();
    if (receipt) {
      setStatus(receipt);
      onConnected?.(receipt);
    }
  }

  const ready = status?.state === 'ready';
  const editor = ready && /^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(status.editorUrl) ? status.editorUrl : null;
  return <section className="hub-connect" aria-labelledby={heading} aria-busy={checking || saving}>
    <header className="hub-connect-heading">
      <span className="hub-connect-mark"><Icon name="workflow" /></span>
      <div>
        <h3 id={heading}>{remote ? 'Connect cloud n8n' : 'Connect local n8n'}</h3>
        <p>View workflow graphs and execution results here. Open the native n8n editor to make changes or run a workflow.</p>
      </div>
    </header>
    {error && <p className="hub-connect-error" role="alert">{error}</p>}
    {checking ? <p role="status">{remote ? 'Checking cloud n8n…' : 'Checking for local n8n…'}</p>
      : status?.state === 'restart_required' && remote ? <p role="status">Settings saved. You can add Studio and MCP credentials before applying them together. On the server, run <code>sudo systemctl restart automation-hub-remote</code>, then reload this workspace.</p>
        : status?.state === 'restart_required' ? <Restart check={restart.refresh} checking={restart.loading} />
        : status?.state === 'configured' ? <p className="hub-connect-note">n8n settings are already configured. See Advanced setup to review or change them.</p>
          : editor ? <>
            <div className="hub-connect-address"><span>{remote ? 'Cloud engine verified' : 'Local engine verified'}</span><code>{editor.replace('http://', '')}</code></div>
            <form className="hub-connect-form" onSubmit={save}>
              <ol>
                <li>
                  <h4>Open the native n8n editor</h4>
                  <p>Under <strong>Settings → n8n API</strong>, select only the four read scopes listed below. New keys start with all available scopes selected.</p>
                  <a className="hub-button" href={`${editor}/settings/api`} target="_blank" rel="noopener noreferrer">Open n8n API settings <Icon name="external" /></a>
                </li>
                <li>
                  <h4>Enter the n8n read key</h4>
                  <ReadKeyField />
                </li>
              </ol>
              <footer>
                <button className="hub-button hub-button-primary" type="submit" disabled={saving}>{saving ? 'Verifying…' : 'Verify and save'}</button>
                <span>Paste the full value from n8n. This saves the verified key to the Hub {remote ? 'on your server' : 'on this Mac'}.</span>
              </footer>
            </form>
          </> : <div className="hub-connect-note">
            {status?.state === 'unavailable' && remote && <p>Check the remote engine with the cloud verification command, then check again.</p>}
            {status?.state === 'unavailable' && !remote && <p>Start Docker Desktop and the managed n8n instance, then check again. See Advanced setup for the start command.</p>}
            <button className="hub-button" type="button" onClick={check}><Icon name="refresh" /> Check again</button>
          </div>}
    {!remote && <Advanced />}
  </section>;
}
