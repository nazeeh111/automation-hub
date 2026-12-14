# Verify Automation Hub

## Replay the demo

From the repository root, use Node.js 24.14+ and npm. The browser test opens the built file with networking disabled. It checks both directions of the comparison, saved-run navigation, reload and narrow screens. It fails on an external request or page error.

```sh
npm ci --ignore-scripts
npm run browser:install
npm run sample:build
node --test checks/sample-reader.mjs
```

Expect four saved runs across three workflows. To repeat the underlying executions, follow the [native replay](../hub/sample/README.md#reproduce). The [Check workflow](../.github/workflows/check.yml) runs that replay on the pinned n8n image.

For the screenshots, run `GRAPH_CAPTURE=1 npm run test:e2e`. The disposable Hub and recording use synthetic data. The files below come from that run. Font metrics and timestamps can vary by platform.

| Capture | Test output |
| --- | --- |
| [First launch](screenshots/first-use.png) | `test-results/first-use.png` |
| [Studio handoff](screenshots/codex-handoff.png) | `test-results/graph/automation-hub-codex.png` |
| Dispatch path in [light](screenshots/dispatch-light.png) and [dark](screenshots/dispatch-dark.png) themes | `test-results/graph/automation-hub-dispatch-{light,dark}.png` |
| [Comparison](screenshots/run-comparison.png) | `test-results/graph/automation-hub-offline.png` |

## Test the application

For workflow-specific acceptance, start with the [criteria map](automation-acceptance.md) and `npm run acceptance -- --list`. Each named group exercises a different boundary on disposable instances. Pick the groups that correspond to a workflow's inputs, permissions and external effects.

Run with Node 24.14+ from this repository. The browser checks use the production build and fresh local state. Docker checks create their own disposable n8n instances and synthetic credentials; do not configure them with a personal workspace.

The pinned upgrade fixture is a source snapshot of the 1.2.2 Mac build inputs. It contains the original app code and dependency lockfile.

Use **Actions → Check → Run workflow** for the extended release checks. This adds Studio HTTP and polling fixtures, author grants, the Codex worker CLI with a local response fixture, a prior-image n8n restore, transfer and batch recovery, and isolated remote workers. On macOS it also boots the signed 1.2.2 service before the candidate and tests the installer with a disposable home. The routine pull-request checks use the current release only. Neither path signs in to a model account or deploys to a rented host.

```sh
npm ci --ignore-scripts
npm run browser:install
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
| Studio authoring | `node checks/author-proof.mjs --fixture-codex --browser` proves draft, diff, native tests, explicit cutover and rollback on a disposable n8n instance. Native scheduled runs identify the original, replacement and restored original. `node --test checks/author.test.mjs` also checks that delayed replacement activation blocks restoration until acknowledged, and that an edited or reactivated original reports drift. [Verified receipt](evidence/authoring.json). |
| Mixed batch | [`node checks/batch/run.mjs`](../checks/batch/README.md) runs 320 synthetic inputs on Docker n8n with a Hub restart, human answers in Chromium, partial failure, selective retry and cancellation. Compare n8n's execution status with [the item receipt](../checks/batch/evidence.json). |

Native screenshots and graph captures use a synthetic workflow or an explicitly labeled recording. Connecting a user's live instance requires their n8n owner setup and authorization.

The [sample capture and provenance](../hub/sample/README.md) include four actual n8n executions, two versions of the dispatch workflow, a held outcome and a failed ledger audit. To capture the full library with the graph fitted to its window, build the app and run `HUB_UI_SCREENSHOTS=test-results/library node --test checks/ui-repro.mjs`.

The live first-use check on December 10, 2026 used the existing ChatGPT login to generate a local heartbeat draft. Two separate n8n 2.49.8 executions verified the ready and missing cases and numeric code 42. Chromium displayed passing evidence and the Hub rejected a publication attempt because the draft had no publication binding. The publication lifecycle check uses deterministic local model responses and a disposable n8n publisher. [Redacted live receipt](evidence/studio-live-first-use.json)

A separate run used the live Codex model and a disposable n8n publisher. The original fired before cutover, the generated repair was the only active version after cutover, and rollback restored the exact original version. Native readback reconciled lost replies, and a stale approval failed after an independent edit. Reproduce with `node checks/author-proof.mjs --browser` after building the UI. [Redacted live publication receipt](evidence/studio-live-publication.json)

### Observed on the development Mac

- [Observed workflow](screenshots/n8n-workflow-live.png) · [its executed version](screenshots/n8n-execution-live.png), captured from a disposable Docker instance.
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
- The [browser-session check](../hub/workers/browser-session/README.md#reproduce) uses the production worker with a disposable account. It exercises the visible login/MFA handoff, same-account session reuse, approved file uploads and downloads, standing permissions, receipt mismatch, and reconciliation after a lost reply. It does not access a personal browser profile.
- [Application checkpoint](screenshots/application-checkpoint.png): the operator saw the retained statement and the exact test-site approval before submission. [Runnable Studio recipes](studio-recipes.md) includes reproduction steps for the six native exports and their edge cases.
- The full local service run passed **70 tests, zero skipped** with `HUB_CHECK_N8N_UPGRADE=1 HUB_STUDIO_PROOF=1 HUB_WORKER_CODEX_EXECUTABLE="$(command -v codex)" npm test`. The Codex transport check uses a local response fixture.

### Checks requiring the operator's environment

| Check | Required input and acceptance |
| --- | --- |
| Connect personal n8n | In **Connection settings**, verify an owner-provisioned read key for the intended instance. Compare a known workflow and its executed version in both Hub and n8n. To exercise controls, separately grant the particular operation and use an approved test workflow. |
| Unattended remote host | Supply the always-on host, trusted TLS name/certificate and its n8n runtime credential. With the Mac disconnected, let an approved native schedule fire there; confirm the native execution, retained worker receipt and reporter acknowledgement before reconnecting. |
| Production Grokbot | Supply a receiver implementing the acknowledgement contract, its dedicated bearer and the names/links approved for that audience. Confirm the receiver retained the delivery key once across disconnect and replay. |
| Real account browser actions | Install an origin/account-specific worker definition and approved file or destination, then complete login/MFA in its dedicated window. Verify a site-issued receipt before treating a write as complete. The included loopback submission already exercises this contract without an employer account. |


## Desktop handoff and Mac replacement

- Run `node --test checks/codex-handoff.test.mjs checks/mac-replacement.test.mjs` to exercise enrollment checks, interrupted saves, provider isolation and recovery after a failed replacement.
- After `npm run build`, run `node checks/desktop-browser.mjs` with Playwright Chromium installed. The test uses disposable local and remote workspaces. It changes a grant, drops a save response and its first readback, reloads and verifies that the same request ID survives. No Desktop prompt is sent.
- The native Mac policy test restricts the handoff to a fixed instruction, a local or remote target and one request ID. The [sample form](screenshots/codex-handoff.png) uses synthetic data.

## Portable workspace release checks

- Run `node checks/engine-switchback.mjs` with the pinned n8n image cached. A synthetic webhook writes once at each owner. Two offline snapshots carry an encrypted destination credential and native execution history out and back. One reply is dropped and reconciled using the destination's receipt.
- Run `node checks/engine-live.mjs --cloud` with the images from the [cloud profile](../cloud/README.md) cached. The Linux test checks the external task runners, selected HTTPS routes, native execution evidence, restart and recreation.
- Run `HUB_CHECK_N8N_UPGRADE=1 node --test checks/backup-n8n.test.mjs` with both documented image versions available. This exercises upgrade and rollback from fresh volumes.
- Run `node checks/mac-smoke.mjs` after the native build to test workflow navigation, rendered output, editor handoff and service reconnection in WKWebView. Run `node checks/mac-installed.mjs` with the installed window open to compare the served assets and check lifecycle behavior.

## Verify live control permissions

Run `node --test checks/scoped-controls.test.mjs` for interrupted replies, event delivery, exact execution lookup and manual publication changes. With Docker running, `node checks/n8n-live.mjs` also creates an isolated engine, verifies one production-mode start, cancels that execution, pauses and restores the identical publication, then revokes the grant. Every workflow and credential used by that check belongs to the disposable instance.
