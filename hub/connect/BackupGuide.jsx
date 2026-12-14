import React from 'react';
import Icon from '../ui/Icon.jsx';

export default function BackupGuide({ remote }) {
  return <section className="hub-connect" aria-label="Backup and restore">
    <div className="hub-connect-heading">
      <span className="hub-connect-mark"><Icon name="device" /></span>
      <div><h2>Backup and restore</h2><p>Manual recovery guide. The Hub does not report whether a snapshot exists or has been verified.</p></div>
    </div>
    <details className="hub-connect-details">
      <summary>Back up and rehearse a Hub restore</summary>
      <p>The Hub snapshot covers durable local state, including settings, retained observations, authoring and worker records, and role tokens. Back up n8n and the code checkout separately.</p>
      <p>{remote ? <>Stop the remote Hub service (for the example unit, <code>automation-hub-remote</code>) and close other clients before capture.</>
        : <>Quit the window, run <code>bash mac/hub stop</code>, and close other clients before capture.</>} From the checkout, use the configured <code>HUB_DATA_DIR</code> as the source and new paths under owner-only storage as destinations.</p>
      <pre><code>{'node maintenance/backup.mjs backup-hub "$SOURCE" "$SNAPSHOT"\nnode maintenance/backup.mjs restore-hub "$SNAPSHOT" "$REHEARSAL"'}</code></pre>
      <p>Verify authentication and retained state in the restored directory with <code>HUB_PORT=0</code> and production n8n disconnected. See <code>maintenance/README.md</code> before replacing an active installation.</p>
    </details>
    <details className="hub-connect-details">
      <summary>Back up and rehearse an n8n restore</summary>
      <p>The offline Docker/SQLite snapshot includes the n8n database, local execution files, and credential encryption material. Preserve the exact image and deployment definition separately. External databases and object storage need their own recovery plan.</p>
      <p>Stop the exact source container and disable its auto-restart before capture. Use <code>engine/README.md</code> for the managed instance’s stop and resume steps.</p>
      <pre><code>{'node maintenance/backup.mjs backup-n8n "$STOPPED_CONTAINER" "$SNAPSHOT"\nnode maintenance/backup.mjs restore-n8n "$SNAPSHOT"'}</code></pre>
      <p>Restore uses fresh isolated storage and checks SQLite and credential decryption. Follow <code>maintenance/README.md</code> before any cutover. Treat both kinds of snapshots as secret material.</p>
    </details>
  </section>;
}
