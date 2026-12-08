import React, { useEffect, useId, useRef, useState } from 'react';
import Icon from '../ui/Icon.jsx';
import './connect.css';

const saveErrors = {
  connect_credentials: 'Paste the key or token itself, without spaces or surrounding text.',
  connect_credential_roles: 'Use a different credential for each role.',
  connect_read_key: 'n8n didn’t accept the read key. Check that it came from this editor and hasn’t expired.',
  connect_read_scopes: 'The read key needs exactly the four permissions shown below its field.',
  connect_publication_key: 'n8n didn’t accept the publication key. Check that it came from this editor and hasn’t expired.',
  connect_publication_scopes: 'The publication key needs exactly the permissions shown under Optional capabilities.',
  connect_mcp_token: 'Enable Instance-level MCP in n8n and copy its current access token.',
  connect_stale: 'The setup changed. Check again before saving.',
  connect_configured: 'The Hub already has n8n settings. Check again to see the current state.',
  connect_engine_unavailable: 'Start the managed n8n instance and check again.',
  connect_private_settings: 'The Hub settings file must be private. See Advanced setup.',
  connect_save_failed: 'The Hub couldn’t save the connection. Check that its private data folder is writable.',
  connect_api_unavailable: 'The managed n8n Public API couldn’t complete verification. Check that the editor is ready and try again.',
};

function KeyField({ name, label, children, required = false }) {
  const id = useId();
  return <label className="hub-connect-field" htmlFor={id}>
    <strong>{label}</strong>
    <input id={id} name={name} type="password" required={required} spellCheck={false}
      autoCapitalize="none" autoComplete="new-password" aria-describedby={`${id}-hint`} maxLength={8192} />
    <span id={`${id}-hint`}>{children}</span>
  </label>;
}

function Restart() {
  return <div className="hub-connect-note" role="status">
    <h4>Settings saved. Restart the Hub to connect.</h4>
    <p>From the Hub checkout, stop and reopen the Mac app. Then return to Automations to see your workflows.</p>
    <pre><code>{'bash mac/hub stop\nbash mac/hub open'}</code></pre>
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

export default function ConnectN8n({ api, onConnected }) {
  const heading = useId();
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [checking, setChecking] = useState(true);
  const [saving, setSaving] = useState(false);
  const pendingCheck = useRef(null);
  const savePending = useRef(false);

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
    const formData = new FormData(form);
    const body = { revision: status.revision };
    for (const name of ['readKey', 'publicationKey', 'mcpToken']) {
      const value = formData.get(name)?.trim();
      if (value) body[name] = value;
    }
    savePending.current = true;
    setSaving(true);
    setError(null);
    let receipt;
    try {
      receipt = await api('/api/connect/save', { method: 'POST', body });
    } catch (failure) {
      setError(saveErrors[failure.code] ?? 'The Hub couldn’t confirm the save. Check again before retrying.');
      // A response may have been lost after commit. Require a fresh status
      // check instead of inviting a blind retry in that case.
      if (!saveErrors[failure.code] || ['connect_stale', 'connect_configured'].includes(failure.code)) setStatus(null);
    } finally {
      savePending.current = false;
      setSaving(false);
    }
    if (receipt) {
      form.reset();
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
        <h3 id={heading}>Connect local n8n</h3>
        <p>See your workflows and recent runs in Automations.</p>
      </div>
    </header>
    {error && <p className="hub-connect-error" role="alert">{error}</p>}
    {checking ? <p role="status">Checking for local n8n…</p>
      : status?.state === 'restart_required' ? <Restart />
        : status?.state === 'configured' ? <p className="hub-connect-note">n8n settings are already configured. See Advanced setup to review or change them.</p>
          : editor ? <>
            <div className="hub-connect-address"><span>Local engine verified</span><code>{editor.replace('http://', '')}</code></div>
            <form className="hub-connect-form" onSubmit={save}>
              <ol>
                <li>
                  <h4>Set up n8n and create a key</h4>
                  <p>Finish owner setup if prompted. In the editor, go to <strong>Settings → n8n API</strong> and create a key with the read permissions below.</p>
                  <a className="hub-button" href={editor} target="_blank" rel="noopener noreferrer">Open n8n editor <Icon name="external" /></a>
                </li>
                <li>
                  <h4>Paste your read key</h4>
                  <KeyField name="readKey" label="Read key" required>
                    Select only <code>workflow:list</code>, <code>workflow:read</code>, <code>execution:list</code> and <code>execution:read</code>.
                  </KeyField>
                  <details className="hub-connect-details">
                    <summary>Optional capabilities</summary>
                    <KeyField name="publicationKey" label="Publication key">
                      For approved Studio publication, create a separate key with only <code>workflow:create</code>, <code>workflow:read</code>, <code>workflow:delete</code>, <code>workflow:activate</code>, <code>workflow:deactivate</code>, <code>execution:list</code> and <code>execution:read</code>.
                    </KeyField>
                    <KeyField name="mcpToken" label="MCP access token">
                      To connect native MCP, copy the access token from <strong>Settings → Instance-level MCP → Connect → API key</strong>.
                    </KeyField>
                  </details>
                </li>
              </ol>
              <footer>
                <button className="hub-button hub-button-primary" type="submit" disabled={saving}>{saving ? 'Verifying…' : 'Verify and save'}</button>
                <span>Verified with local n8n and saved on this Mac.</span>
              </footer>
            </form>
          </> : <div className="hub-connect-note">
            {status?.state === 'unavailable' && <p>Start Docker Desktop and the managed n8n instance, then check again. See Advanced setup for the start command.</p>}
            <button className="hub-button" type="button" onClick={check}><Icon name="refresh" /> Check again</button>
          </div>}
    <Advanced />
  </section>;
}
