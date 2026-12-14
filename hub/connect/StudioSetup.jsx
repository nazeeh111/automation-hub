import React, { useState } from 'react';
import { Failure, Loading, Status, useResource } from '../ui/AutomationParts.jsx';
import ManagedKey from './ManagedKey.jsx';
import Icon from '../ui/Icon.jsx';
import { automationLink } from '../ui/routes.mjs';

function AuthoringChecks({ api, remote }) {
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
          {result.localDraftReady && <> New requests without a workflow target can build and test {remote ? 'on this server with an available authoring client' : 'locally'}.</>}
        </> : <>
          <Status value="unavailable">Unavailable</Status> Check Docker on the Hub host and the pinned image in <code>engine/compose.yaml</code>, then check again.
        </>}</dd>
      </div>
      <div>
        <dt>Publication connection</dt>
        <dd>{result.publicationReady ? <>
          <Status value="online">{result.publicationTarget === 'fixture' ? 'Verified fixture target' : 'Verified'}</Status>{' '}
          The Hub verified the target and required API access. Publishing still requires passing request evidence and operator approval.
          {result.additionalScopeCount > 0 && <p>This key also grants {result.additionalScopeCount} additional {result.additionalScopeCount === 1 ? 'permission' : 'permissions'}. To narrow it, use the n8n scopes listed under Set up the publication connection.</p>}
        </> : <>
          <Status value="unavailable">Unavailable</Status>{' '}
          {result.publicationReason || result.reason || 'Check the dedicated loopback engine and separate Author key.'}
        </>}</dd>
      </div>
      {result.publicationReady && result.controlAccess && <div>
        <dt>Provider controls</dt>
        <dd>{result.controlAccess === 'disabled' ? <>Off. To use live controls, enable <code>HUB_N8N_CONTROLS=1</code> on the connected Hub and restart it.</> :
          <>Each published version needs approval in <strong>Provider access</strong>. {result.controlAccess === 'enabled'
            ? 'The Studio key supports Stop.' : <>Stop requires <code>execution:stop</code> on the Studio key.</>}</>}</dd>
      </div>}
      {result.publicationReady && typeof result.cutoverReady === 'boolean' && <div>
        <dt>Replace a published workflow</dt>
        <dd>{result.cutoverReady ? 'Synchronous trigger cutover available' :
          'New workflows can be published. Replacing live triggers requires a planned change to the engine’s scheduling mode.'}</dd>
      </div>}
      {result.publicationReady && <div>
        <dt>Credential references</dt>
        <dd>{result.credentialBindingReady ? 'Metadata read available' :
          <>For workflows that need credentials, enable <code>credential:read</code> on the separate Studio key and check again.</>}</dd>
      </div>}
    </dl>}
    <button type="button" className="hub-button" onClick={refresh} disabled={loading}><Icon name="refresh" /> Check authoring setup again</button>
  </>;
}

export default function StudioSetup({ api, remote = false }) {
  const [checking, setChecking] = useState(false);
  return <section className="hub-connect" aria-label="Studio and publication">
    <div className="hub-connect-heading">
      <span className="hub-connect-mark"><Icon name="document" /></span>
      <div><h2>Studio and publication</h2><p>Build and test with isolated fixtures, then review a specific revision for publishing.</p></div>
    </div>
    {checking ? <AuthoringChecks api={api} remote={remote} /> : <button type="button" className="hub-button" onClick={() => setChecking(true)}>
      Check authoring setup
    </button>}
    <details className="hub-connect-details">
      <summary>Set up Build and test</summary>
      {remote ? <p>Studio runs its fixture tests on this server. To generate drafts with the built-in Codex action, install Codex CLI and sign in as the Hub service account on the server. A Mac sign-in stays on the Mac. A compatible agent can also author directly through n8n MCP.</p> : <p>Start local Docker and make the exact image pinned in <code>engine/compose.yaml</code> available locally. Install Codex CLI and run <code>codex login</code> under the account running the Hub. Choose ChatGPT sign-in. This path needs no OpenAI API key. If the Hub cannot find <code>codex</code>, set <code>HUB_AUTHOR_CODEX_BIN</code> to its absolute path in private <code>service.env</code> and restart the Hub.</p>}
      <p>In Studio, create an automation request with acceptance criteria and choose <strong>Build and test</strong>. Review the native graph, fixture results, and any untested criteria before considering publication. See <code>hub/studio/README.md</code>.</p>
      <p>New requests without an existing workflow target can build and test before the publication connection is set up. To publish a local draft later, select <strong>Bind and retest for publication</strong> in its request detail and review the new revision.</p>
      <a className="hub-button" href={automationLink('authoring')}>Open Studio <Icon name="arrow" /></a>
    </details>
    <ManagedKey api={api} remote={remote} publication />
  </section>;
}
