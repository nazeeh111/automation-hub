import React from 'react';
import Icon from '../ui/Icon.jsx';

export default function ReportingSetup({ remote }) {
  return <section className="hub-connect" aria-label="Reporting bridge">
    <div className="hub-connect-heading">
      <span className="hub-connect-mark"><Icon name="inbox" /></span>
      <div>
        <h2>Reporting bridge</h2>
        <p>Optional handoff to a separate receiver. The operator Hub does not observe bridge process or delivery status here.</p>
      </div>
    </div>
    <details className="hub-connect-details">
      <summary>Set up or verify the reporting handoff</summary>
      <p>Run the bridge on the same host as this Hub. Point it at the Hub’s private loopback service with its reporter role, and keep the bridge checkpoint in a separate private state directory. Configure the approved receiver URL and a separate outbound token in the bridge’s private environment. The receiver must durably acknowledge and deduplicate deliveries.</p>
      <p>{remote ? <>Check the bridge process with <code>systemctl is-active automation-hub-grokbot</code>.</> : 'If installed as a LaunchAgent, check that the bridge process is running.'} Read source health with <code>node hub/report.mjs summary</code> under the correct <code>HUB_DATA_DIR</code>, and compare the feed and cursor with the receiver’s last acknowledged delivery.</p>
      <p>See <code>docs/reporting.md</code> for the receiver contract and {remote ? 'the remote systemd setup in hub/remote/README.md' : 'the optional LaunchAgent setup'}.</p>
    </details>
  </section>;
}
