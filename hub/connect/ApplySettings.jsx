import React from 'react';

export default function ApplySettings({ remote = false }) {
  if (remote) return <>After active Studio tests and worker steps finish, run <code>sudo systemctl restart automation-hub-remote</code> on the server.</>;
  if (navigator.userAgent.includes('AutomationHubNative/1')) {
    return <a className="hub-button" href="/native/restart-service">Apply saved settings…</a>;
  }
  return <>In the Automation Hub Next menu choose <strong>Restart Background Service</strong>.</>;
}
