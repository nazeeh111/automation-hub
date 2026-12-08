# Verify an asynchronous artifact pipeline

From the repository root, run:

```sh
node checks/async-pipeline.mjs
```

The check needs Node.js, a local Docker socket, and the cached [pinned n8n image](../../engine/compose.yaml). It imports inactive drafts into a uniquely named, disposable container and runs each draft with n8n’s native CLI. The provider and destination are simulated HTTP endpoints on the container’s loopback, and the simulator retains uploaded bytes in memory. The container has no external network access, published ports, or host mounts. Only disposable Header Auth credentials are used, and both the credentials and execution files are removed with the container. The Hub service and any installed engine are outside this rehearsal.

| Case | Evidence checked |
| --- | --- |
| Success | One `202 Accepted`, two separated status polls (`pending` → `complete`), download of a deterministic 1,600 × 1,600 BMP (7,680,054 bytes), native gzip compression, publication to the authorized fake destination, and a separate read of the exact destination object. The high-entropy image keeps the archive above 7 MiB, so the write also exercises a media-sized transfer. The simulator decompresses the upload and compares it byte-for-byte with the original. The destination’s archive size and SHA-256 must match n8n’s independently computed fingerprint before the workflow reports `verified`. |
| Receipt mismatch | The destination stores the correct archive and returns a successful POST acknowledgement, but the subsequent receipt read reports the wrong SHA-256. n8n fails verification and does not republish the object. |
| Provider failure | The accepted job transitions from pending to failed. n8n stops before download or publication. |
| Poll limit | The accepted job remains pending for all three allowed polls. n8n stops before download or publication. |
| Destination denied | The receipt-only credential is refused at publication. No object is stored. |

There is one Manual Trigger and no schedule, webhook, or automatic write retry. The short Wait exercises polling in one native execution; the check does not cover crash recovery, long-wait persistence, or a live provider’s API, limits, or permissions.

## Export an inactive draft

```sh
node hub/pipelines/async-workflow.mjs > async-pipeline.json
```

Import this JSON as a new workflow in n8n. The export has no workflow ID, pinned data, or credential references. `Pipeline settings` contains intentionally unreachable origins and the example poll budget. For an approved adaptation, configure the exact provider and destination origins and adapt the request paths and response mappings to their documented contracts. Bind the smallest authorized publish and receipt credentials to `Publish archive` and `Read exact receipt`, respectively. The current destination contract addresses the single `approved` destination and keys the object by the accepted job ID. The `Fingerprint archive` Code node uses Node’s `crypto` module; the rehearsal allows only that additional built-in in the dedicated runner.

Run the draft manually against approved test endpoints before adopting it. A publish response alone is insufficient: use the exact accepted job ID to inspect the destination, and reconcile a missing or mismatched receipt or an interrupted publish before submitting again.
