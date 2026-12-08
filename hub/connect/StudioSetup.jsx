import React, { useState } from 'react';
import { Failure, Loading, Status, useResource } from '../ui/AutomationParts.jsx';
import Icon from '../ui/Icon.jsx';
import { automationLink } from '../ui/routes.mjs';

function AuthoringChecks({ api }) {
  const { data, loading, error, refresh } = useResource(api, '/api/author?view=capabilities');
  const result = !loading && !error ? data?.capabilities : null;
  return <>
    {loading && <Loading>Checking Studio and the publication engine…</Loading>}
    {error && <Failure error="The Hub couldn’t check the authoring runtimes." />}
    {result && <dl className="hub-connect-diagnostics">
      <div>
        <dt>Build and test</dt>
        <dd>{(result.studioReady ?? result.configured) ? <>
          <Status value="online">Isolated runtime verified</Status> The n8n catalog check passed. This check does not sign in to Codex or run an automation request.
          {result.localDraftReady && <> New requests without a workflow target can build and test locally.</>}
        </> : <>
          <Status value="unavailable">Unavailable</Status> Check local Docker and the pinned image in <code>engine/compose.yaml</code>, then check again.
        </>}</dd>
      </div>
      <div>
        <dt>Publication connection</dt>
        <dd>{result.publicationReady ? <>
          <Status value="online">{result.publicationTarget === 'fixture' ? 'Verified fixture target' : 'Verified'}</Status>{' '}
          The Hub verified the target and required API access. Publishing still requires passing request evidence and operator approval.
        </> : <>
          <Status value="unavailable">Unavailable</Status>{' '}
          {result.publicationReason || result.reason || 'Check the dedicated loopback engine and separate Author key.'}
        </>}</dd>
      </div>
      {result.publicationReady && <div>
        <dt>Credential references</dt>
        <dd>{result.credentialBindingReady ? 'Metadata read available' :
          <>For workflows that need credentials, enable <code>credential:read</code> on the separate Studio key and check again.</>}</dd>
      </div>}
    </dl>}
    <button type="button" className="hub-button" onClick={refresh} disabled={loading}><Icon name="refresh" /> Check authoring setup again</button>
  </>;
}

export default function StudioSetup({ api }) {
  const [checking, setChecking] = useState(false);
  return <section className="hub-connect" aria-label="Studio and publication">
    <div className="hub-connect-heading">
      <span className="hub-connect-mark"><Icon name="document" /></span>
      <div><h2>Studio and publication</h2><p>Build and test with isolated fixtures, then review a specific revision for publishing.</p></div>
    </div>
    {checking ? <AuthoringChecks api={api} /> : <button type="button" className="hub-button" onClick={() => setChecking(true)}>
      Check authoring setup
    </button>}
    <details className="hub-connect-details">
      <summary>Set up Build and test</summary>
      <p>Start local Docker and make the exact image pinned in <code>engine/compose.yaml</code> available locally. Install Codex CLI and sign in as the account running the Hub. If the Hub cannot find <code>codex</code>, set <code>HUB_AUTHOR_CODEX_BIN</code> to its absolute path in private <code>service.env</code> and restart the Hub.</p>
      <p>In Studio, create an automation request with acceptance criteria and choose <strong>Build and test</strong>. Review the native graph, fixture results, and any untested criteria before considering publication. See <code>hub/studio/README.md</code>.</p>
      <p>New requests without an existing workflow target can build and test before the publication connection is set up. To publish a local draft later, select <strong>Bind and retest for publication</strong> in its request detail and review the new revision.</p>
      <a className="hub-button" href={automationLink('authoring')}>Open Studio <Icon name="arrow" /></a>
    </details>
    <details className="hub-connect-details">
      <summary>Set up the publication connection</summary>
      <ol className="hub-connect-instructions">
        <li>Start the dedicated managed engine with the pinned Compose image and its data volume. The Hub must see it in the local Docker context.</li>
        <li>In private <code>service.env</code>, set <code>HUB_AUTHOR_N8N_URL</code> to the engine’s <code>http://127.0.0.1:&lt;port&gt;</code> address and <code>HUB_AUTHOR_N8N_CONTAINER</code> to <code>automation-hub-engine-local-n8n-1</code>.</li>
        <li>In that engine’s <strong>Settings → n8n API</strong>, create a separate key for <code>HUB_AUTHOR_N8N_API_KEY</code> with <code>workflow:create</code>, <code>workflow:read</code>, <code>workflow:activate</code>, <code>workflow:deactivate</code>, <code>execution:list</code>, and <code>execution:read</code>.</li>
        <li>Restart the Hub and check authoring setup again. See <code>hub/author/CONTRACT.md</code> for target requirements.</li>
      </ol>
    </details>
  </section>;
}
