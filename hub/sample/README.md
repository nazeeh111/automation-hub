# n8n sample workspace

This is a dated, read-only capture of three workflows run in disposable n8n. Every input is a synthetic record defined in [`workflows.mjs`](./workflows.mjs). The sample can be opened without an n8n connection; switch back to the live workspace to leave it. The capture never enters the live workflow inventory, feed, settings, or favorites.

| Workflow | What the capture shows |
| --- | --- |
| **Reconcile dispatch receipts** · `dispatch` | Two runs on two saved versions of an eleven-node graph. The release run deduplicates ten scans to eight receipts, releases six matched receipts (62 pieces across three depots) into `dispatch-release.csv`, and queues two exceptions for recheck. The held run deduplicates seven scans to six, all short; it follows the hold path, which records 26 missing pieces. No release file is produced on that run. |
| **Build shelf replenishment list** · `inventory` | Five aisles split into three needing replenishment and two already at target. The replenishment path calculates and ranks pick quantities and produces `shelf-restock.csv`. |
| **Audit transfer ledger** · `controls` | Four paired transfers have a net variance of one. The workflow stops at **Reject ledger close**; the close branch is untraversed. |

[`evidence.json`](./evidence.json) is the manifest and the data served by [`service.mjs`](./service.mjs). It records the engine version, platform, image ID and repository digest, UTC capture time, and actual workflow, version and execution identities and timestamps. Workflow IDs are stable import IDs; n8n assigns version and execution IDs. Each captured execution includes its saved graph (`graphSource: "execution"`), observer-projected node attempts with timing and per-port item counts, `result.edges` from native input provenance, and sanitized previews and artifact metadata. The supplemental `trace` cross-checks those projections: an absent node run has `runs: 0` and `portItems: []`; on a visited decision node, `0` on a port means no item was emitted there. `traversed: true` means the downstream run lists that edge as an input source. The service preserves both native manual-run successes for the dispatch workflow; “Held” is a business outcome, not an n8n failure.

The manifest’s `source.responses` entries hash the exact decoded response body bytes that the capture read from n8n's Public API. `source.projectionSha256` hashes compact `JSON.stringify(workflows)` in the manifest. The capture process checks the graph, native identities, port counts, branch traversal, summaries and file metadata before writing the manifest. The checked-in data contains projections and hashes only; the raw responses, workflow bodies from n8n, disposable owner credentials, and binary contents are discarded.

## Reproduce

To explore the existing recording, [download or build the offline viewer](../../docs/compare-runs.md). To reproduce the executions, start Docker and use Node.js 24.14+ at the repository root. Pull the pinned image once, then the replay runs without external network access.

```sh
docker pull docker.n8n.io/n8nio/n8n:2.50.9@sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573
node checks/sample-capture.mjs
node --test checks/sample.test.mjs
```

The replay prints `Verified 4 native executions across 3 isolated workflows` and a UTC time. The fixture checks quantities and exception counts inside the disposable engine. Only permitted preview fields leave it.

The capture requires no running Hub or n8n instance, no private configuration, and no external account. It uses a randomly named container with `--network none`, no published ports or host mounts, and a private tmpfs for n8n data. n8n's local CLI imports the stable definitions, native MCP starts the manual runs, and the Public API provides the captured graph/version/execution responses. The container and its state are removed on exit. By default the command compares the fresh graphs, statuses, node outputs, branch traces and artifact metadata against the checked-in capture. Use `node checks/sample-capture.mjs --write-evidence` to replace the checked-in projections. Fresh timestamps, native version IDs, and response hashes are expected.

## Hub routes

The sample mirrors the observer GETs under `/api/sample/n8n`: inventory, `/upcoming`, `/workflows/:id`, `/workflows/:id/versions/:versionId`, `/workflows/:id/executions/:executionId`, and `/runs?state=active|recent&limit=…`. The inventory's `defaultWorkflowId` and `defaultExecutionId` select the real dispatch release execution from the capture. The aggregate recent list contains completed records with workflow names and supports optional `workflowId` filtering; the active list is empty with unavailable coverage because the captured instance cannot observe live activity. `/workflows/:id/runs[/:executionId]` also exposes per-workflow history. Every successful response includes `sample: true` and `sourceEvidenceAt`. Controls are empty, editor URLs are null, and upcoming validates the normal date range without returning live projections. Write methods return 405. The sample provider has no credentials, network client, database, timer, or event emitter.
