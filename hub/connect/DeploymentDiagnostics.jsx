import React from 'react';
import { Failure, Status, Timestamp } from '../ui/AutomationParts.jsx';
import Icon from '../ui/Icon.jsx';

export default function DeploymentDiagnostics({ resource }) {
  const { data, error, loading, refresh } = resource;
  if (error && !data) return <Failure error="The Hub couldn’t identify this deployment." retry={refresh} />;
  if (data?.deployment !== 'remote') return null;

  const { runtime, observedAt, monthlyEstimate } = data;
  const listening = runtime.listener === 'listening';
  const recovered = runtime.workerRecovery === 'ready';
  return <section className="hub-connect" aria-label="Remote deployment">
    <div className="hub-connect-heading">
      <span className="hub-connect-mark"><Icon name="device" /></span>
      <div><h2>Remote deployment</h2><p>This is the operator Hub on the remote host. The worker HTTPS listener is separate.</p></div>
    </div>
    {error && <Failure error="The Hub couldn’t refresh deployment diagnostics. Showing the last observation." />}
    <dl className="hub-connect-diagnostics">
      <div>
        <dt>Worker HTTPS listener</dt>
        <dd><Status value={listening ? 'online' : 'unavailable'}>{listening ? 'Listening on the remote host' : 'Unavailable'}</Status>{' '}
          {runtime.origin && <code>{runtime.origin}</code>}
        </dd>
      </div>
      <div>
        <dt>Hub worker recovery</dt>
        <dd><Status value={recovered ? 'online' : 'unavailable'}>{recovered ? 'Ready' : 'Unavailable'}</Status></dd>
      </div>
      <div>
        <dt>Operator cost estimate</dt>
        <dd>{monthlyEstimate ? <strong>{monthlyEstimate.currency} {monthlyEstimate.amount} / month</strong> : <strong>Unknown</strong>}
          {' · '}This is an operator estimate, with no billing data from a provider.
        </dd>
      </div>
    </dl>
    <p>Last host observation: <Timestamp value={observedAt} />. The listener state does not measure reachability from n8n or the outcome of a run.</p>
    <button type="button" className="hub-button" disabled={loading} onClick={refresh}><Icon name="refresh" /> Refresh deployment status</button>
    <details className="hub-connect-details">
      <summary>Remote runtime and estimate setup</summary>
      <p>In the remote n8n editor, configure a dedicated <strong>Header Auth</strong> credential for the remote <code>runtime.token</code>. Use the worker HTTPS origin from that n8n host and keep certificate verification enabled. Check <code>/api/workers/health</code> from an allowed host with the runtime credential to verify network and TLS reachability. For this operator UI, use SSH forwarding to the remote Hub loopback port.</p>
      <p>To show a monthly estimate, set <code>HUB_REMOTE_MONTHLY_ESTIMATE</code> (for example <code>12.50</code>) and <code>HUB_REMOTE_ESTIMATE_CURRENCY</code> (for example <code>USD</code>) in the private remote service environment, then restart the remote worker host. See <code>hub/remote/README.md</code>.</p>
    </details>
  </section>;
}
