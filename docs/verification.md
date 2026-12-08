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
| Studio authoring | `node checks/author-proof.mjs --fixture-codex --browser` proves draft, diff, native tests, explicit cutover and rollback on a disposable n8n instance. Native scheduled runs identify the original, replacement and restored original; lost pause and stop replies reconcile without repeating the writes. [Verified receipt](evidence/authoring.json). |
| Mixed batch | [`node checks/batch/run.mjs`](../checks/batch/README.md) runs 320 synthetic inputs on Docker n8n with a Hub restart, human answers in Chromium, partial failure, selective retry and cancellation. Compare n8n's execution status with [the item receipt](../checks/batch/evidence.json). |

Native screenshots and graph captures use a synthetic workflow or an explicitly labeled recording. Connecting a user's live instance requires their n8n owner setup and authorization.

The [sample capture and provenance](../hub/sample/README.md) include four actual n8n executions, two versions of the dispatch workflow, a held outcome and a failed ledger audit. [Light](screenshots/dispatch-light.png) · [Dark](screenshots/dispatch-dark.png). Regenerate these screenshots with `HUB_UI_SCREENSHOTS=docs/screenshots node --test checks/ui-repro.mjs` after building.

The live Codex CLI attempt used the existing ChatGPT login and stopped in drafting with `codex_quota` (“The configured Codex login has reached its usage limit.”). It produced no draft or publication. The successful proof used the real CLI with deterministic local responses and native n8n execution; it establishes the fixture lifecycle.

### Observed on the development Mac

- External creation appeared in **14.6 s**, publication/version change in **13.3 s**, tag assignment in **14.6 s**, and the external run in **11.0 s**, without a manual refresh. These are observations from one rehearsal, not latency guarantees. [Actual workflow](screenshots/n8n-workflow-live.png) · [actual executed version](screenshots/n8n-execution-live.png).
- The 320-item mixed batch ended **319 completed, one deliberate failure**. Reopening the same run retained the eight previously completed items; reconciliation retried only the write proven absent.
- Regressions from independent review include a rejected graph incorrectly authorizing preview fields, a stale waiting row superseded by a terminal result, and partial history reads destroying prior observations. Reproduce with `node --test checks/telemetry-review.test.mjs`.
- `node checks/graph-browser.mjs` verifies recorded transfers, node selection and the attempt timeline, a 360-node graph, keyboard controls and responsive layouts. The adjacent snapshot selector switches current, executed and historical graphs without substituting one for another.

### December 8 follow-up

- The Docker observer rehearsal discovered external creation in **14.28 s**, version/publication change in **12.86 s**, tag assignment in **14.78 s** and a successful native run in **10.71 s**. It exercised native MCP, the timer, DST handling, retry/stop, source-specific graphs, redacted file metadata and offline recovery. Reproduce with `node checks/n8n-live.mjs --screenshots`.
- `npm run test:e2e` now includes the built settings page at 320px, all six editable recipe starters, publication links, status filtering, the recorded terminal outputs and a keyboard-accessible jump to [the last node in a 360-node graph](screenshots/large-graph-selection.png). These UI checks use synthetic inputs or the labeled recording.
- The [maintenance receipt](../maintenance/evidence.md) records the disposable backup, decryption, version upgrade, signed native bundle and 320-item restart checks, including the builds used. It does not certify a personal backup or upgrade.
- The [Mac execution inspector](screenshots/mac-execution.png) was captured in the built WKWebView using a synthetic workflow. The native acceptance check selected the workflow, fitted the graph, inspected output, switched appearance and opened the editor. Closing and reopening the window preserved the observer PID.
- In [the application and document journey](evidence/worker-journeys.json), a private loopback test site accepted the approved application and deliberately dropped its reply. The next step read receipt `aeef2c5a-dd41-4cc4-91e6-3d72179f29b1` without submitting again. The separately approved document matched the preview’s SHA-256. Each continuation verified its own native execution and version. Reproduce with `node checks/workers-journeys.mjs`.
- `node checks/remote-rehearsal.mjs` exercises TLS, a disconnected local Hub, a native n8n timer and a local-only item that can resume on reconnect. The [deployment guide](../hub/remote/README.md) distinguishes this container rehearsal from a second physical host.
- `node --test checks/grokbot.test.mjs` exercises authenticated outbound reporting to a real loopback receiver, including a lost acknowledgement and restart/replay. Production Grokbot delivery requires the [receiving adapter and its credential](reporting.md).
