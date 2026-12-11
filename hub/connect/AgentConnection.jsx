import React, { useRef, useState } from 'react';
import { safeLink } from '../ui/AutomationParts.jsx';

export default function AgentConnection({ baseUrl, managedRemote = false, gatewayUrl }) {
  const [client, setClient] = useState('generic');
  const [notice, setNotice] = useState('');
  const [hostedOverride, setHostedOverride] = useState(null);
  const hostedUrl = hostedOverride ?? gatewayUrl ?? '';
  const field = useRef(null);
  const base = safeLink(baseUrl);
  const hosted = safeLink(hostedUrl.trim());
  const selected = hosted && new URL(hosted);
  const validHosted = selected?.protocol === 'https:' && !selected.search && !selected.hash &&
    selected.pathname.endsWith('/mcp-server/http');
  const localEndpoint = base && new URL('mcp-server/http', base.replace(/\/?$/, '/')).href;
  const endpoint = hostedUrl.trim() ? (validHosted ? hosted : null) : localEndpoint;
  const loopback = endpoint && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname);
  const value = client === 'codex' && endpoint
    ? ['[mcp_servers.automation_hub_n8n]', 'url = ' + JSON.stringify(endpoint),
      'bearer_token_env_var = "HUB_N8N_MCP_TOKEN"', 'default_tools_approval_mode = "writes"'].join('\n')
    : endpoint;

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setNotice('Copied.');
    } catch {
      field.current.select();
      setNotice('Selected. Use your system copy shortcut.');
    }
  }

  return <details className="hub-connect-details">
    <summary>Connect an agent to n8n</summary>
    <p>In n8n, enable Instance-level MCP and open <strong>Connect a client</strong>. Choose the workflows your account will expose. Use the Server URL shown there for your client.</p>
    <label className="hub-connect-field">Hosted MCP server URL (optional)
      <input type="url" placeholder="https://hooks.example.org/mcp-server/http" value={hostedUrl}
        autoComplete="off" spellCheck={false} onChange={event => { setHostedOverride(event.target.value); setNotice(''); }} />
    </label>
    {hostedUrl.trim() && !validHosted && <p role="alert">Enter the HTTPS server URL ending in /mcp-server/http. Keep credentials in the client’s secret store.</p>}
    {validHosted && <p>{gatewayUrl && hostedUrl === gatewayUrl
      ? 'The running cloud gateway is configured for this address. Verify access from your hosted agent.'
      : 'Client configuration preview. Verify access from the hosted agent after enabling the MCP route on your server.'}</p>}
    {endpoint && <>
      <label className="hub-connect-field">Client
        <select aria-label="Client" value={client} onChange={event => { setClient(event.target.value); setNotice(''); }}>
          <option value="generic">GrokBot or another HTTP MCP client</option>
          <option value="codex">Codex</option>
        </select>
      </label>
      {client === 'codex'
        ? <p>Add this entry to your workspace’s <code>.codex/config.toml</code>. Set <code>HUB_N8N_MCP_TOKEN</code> privately in the client environment and reopen the workspace.</p>
        : managedRemote ? <p>Choose Streamable HTTP and store your n8n MCP access token in the client’s secret store. Send it as an Authorization bearer token. {!gatewayUrl && 'For a hosted agent, enable the optional public MCP route and use your public HTTPS hostname with the same path. '}The supplied gateway exposes the token-authenticated endpoint only.</p>
        : <p>Choose Streamable HTTP in a compatible client. Use OAuth if supported, or store the n8n MCP access token in the client’s secret store and send it as an Authorization bearer token.</p>}
      <label className="hub-connect-field hub-author-command">{client === 'codex' ? 'Codex configuration' : 'Server URL for this workspace'}
        <textarea ref={field} rows={client === 'codex' ? 4 : 2} readOnly value={value} />
      </label>
      <button type="button" className="hub-button" onClick={copy}>{client === 'codex' ? 'Copy configuration' : 'Copy server URL'}</button>
      {notice && <p role="status">{notice}</p>}
      {loopback && <p>This loopback address works on the n8n host. A hosted agent needs a reachable, authenticated HTTPS endpoint for the same n8n instance.</p>}
    </>}
    <p>In the agent, list available tools and inspect an exposed workflow to verify access. Each client uses its n8n account permissions. For AI steps inside a workflow, configure a model credential in n8n and run a test there.</p>
    <a href="https://docs.n8n.io/connect/connect-to-n8n-mcp-server/" target="_blank" rel="noreferrer">n8n client setup and permissions</a>
  </details>;
}
