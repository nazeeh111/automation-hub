# Verify the visualizer

Run with Node 24.14+ from this repository. The browser checks use the production build and fresh local state. Docker checks create their own disposable n8n instances and synthetic credentials; do not configure them with a personal workspace.

```sh
npm ci
npm run browser:install
npm run build
npm run test:e2e
```

For service, discovery and restore verification, start Docker Desktop and install the pinned image described in the [engine guide](../engine/README.md):

```sh
npm test
node checks/n8n-live.mjs --screenshots
```

| Evidence | What distinguishes a pass |
| --- | --- |
| External discovery | Create and edit a workflow, assign a native tag and start a run outside the Hub. The observer and built UI pick up the matching IDs without a manual refresh. |
| Version and node evidence | Compare canvas nodes, edges, executed ID/version, result fields and CSV metadata against the same disposable n8n execution. No credentials or raw provider payloads may appear in screenshots. |
| Offline recovery | Restart with n8n offline. Previously inspected evidence retains its timestamp and graph; the UI must not offer stale native control actions. |
| Replay and roles | A reporter replays deduplicated events after restart; cursor and feed identity checks reject invalid checkpoints. Reporter credentials cannot read workflow data or change favorites. |
| Verified restore | Restore to a fresh private directory or volume, then read back authenticated Hub state and verify native workflow data and credential decryption in an isolated n8n instance. |
| macOS lifecycle | The native window opens the authenticated canvas. Close and reopen it; the observer must still have the same PID. [Native verification](../mac/README.md). |
| Studio authoring | `node checks/author-proof.mjs --fixture-codex` drives a local model-response fixture through draft, diff, native tests, approval, publication, schedule execution, conflict detection and rollback on a disposable n8n instance. |
| Mixed batch | [`node checks/batch/run.mjs`](../checks/batch/README.md) runs 320 synthetic inputs on Docker n8n with a Hub restart, human answers in Chromium, partial failure, selective retry and cancellation. Compare n8n's execution status with [the item receipt](../checks/batch/evidence.json). |

Native screenshots and graph captures use a synthetic workflow or an explicitly labeled recording. Connecting a user's live instance requires their n8n owner setup and authorization.

The [sample capture and provenance](../hub/sample/README.md) include four actual n8n executions, two versions of the dispatch workflow, a held outcome and a failed ledger audit. [Light](screenshots/dispatch-light.png) · [Dark](screenshots/dispatch-dark.png). Regenerate these screenshots with `HUB_UI_SCREENSHOTS=docs/screenshots node --test checks/ui-repro.mjs` after building.

Live Codex generation was not verified: the signed-in account reported a usage limit. A real CLI with a deterministic Responses fixture verifies transport and isolation; native n8n executes the test graph. This does not certify a live model answer or any production external effect.
