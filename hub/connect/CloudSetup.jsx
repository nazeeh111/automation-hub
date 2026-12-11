import React, { useState } from 'react';

export default function CloudSetup() {
  const native = navigator.userAgent.includes('AutomationHubCloud/1');
  const [host, setHost] = useState('');
  const [zone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Etc/UTC');
  const validHost = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/.test(host);
  let validZone = /^[A-Za-z0-9][A-Za-z0-9_+/-]{0,127}$/.test(zone);
  let selectedZone = zone;
  if (validZone) {
    try {
      const canonical = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
      selectedZone = zone.toLowerCase() === 'etc/utc' ? 'Etc/UTC' : canonical;
    }
    catch { validZone = false; }
  }

  const nativeLink = action => '/native/cloud?' + new URLSearchParams({ action, host, zone: selectedZone });
  return <details className="hub-connect-details">
    <summary>Set up continuous cloud execution</summary>
    <p>Prepare a fresh, dedicated Ubuntu 24.04 LTS server on OVHcloud or another provider. It needs outbound HTTPS, an SSH key and a login with passwordless sudo. Verify the host fingerprint using your provider’s console and save a trusted SSH alias on your Mac.</p>
    <label className="hub-connect-field">SSH config alias
      <input value={host} onChange={e => setHost(e.target.value)} placeholder="my-hub" autoCapitalize="none" spellCheck={false} />
    </label>
    {host && !validHost && <p role="alert">Use an alias starting with a letter or number. It can include periods, underscores and hyphens.</p>}
    <label className="hub-connect-field">Workflow timezone
      <input value={zone} onChange={e => setZone(e.target.value)} placeholder="Etc/UTC" autoCapitalize="none" spellCheck={false} />
    </label>
    {!validZone && <p role="alert">Enter an IANA timezone such as Europe/London.</p>}
    {validHost && validZone && <>
      {native ? <>
        <p>Install this app’s release on the server. Terminal shows progress and keeps the secure connection open.</p>
        <a className="hub-button hub-button-primary" href={nativeLink('setup')}>Install and connect to {host}</a>
        <details><summary>Already installed</summary>
          <a className="hub-button" href={nativeLink('open')}>Open cloud workspace</a>{' '}
          <a className="hub-button" href={nativeLink('verify')}>Verify cloud services</a>
        </details>
      </> : <><p>Run this from the matching Hub checkout on your Mac. It installs the cloud workspace, checks its services and opens your secure connection.</p>
      <pre><code>{'cloud/connect setup ' + host + ' ' + selectedZone}</code></pre>
      <details><summary>Reconnect or check an existing host</summary>
        <pre><code>{'cloud/connect open ' + host + '\ncloud/connect verify ' + host}</code></pre>
      </details></>}
      <p>Keep the SSH tunnel open to finish n8n account setup and connect the remote Hub. The services continue on the server when you close the tunnel.</p>
    </>}
    <p>The installer creates a separate workspace. Before moving a schedule, reconcile pending destination actions, retire its source trigger, then activate and verify the destination copy. Bind credentials and replace any workers or models that require your Mac.</p>
  </details>;
}
