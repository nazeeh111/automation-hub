# Verification

These checks use disposable workspaces and synthetic inputs. The Docker checks create independently named n8n instances; they do not require a production API key. Start Docker Desktop, install Node 24.14+, run `npm ci`, install Chromium with `npm run browser:install`, and make the pinned n8n image in [the engine guide](../engine/README.md) available locally.

| Check | Reproduce | Evidence it checks |
| --- | --- | --- |
| Service, calendar, workers, backup and reporting | `HUB_STUDIO_PROOF=1 HUB_WORKER_CODEX_EXECUTABLE="$(command -v codex)" npm test` | Scoped roles, persistence, DST/series exceptions, replay, selective retry, isolation, and restored n8n credentials that can actually be decrypted. A missing optional executable is identified by the test runner. |
| Production UI and vault handoff | `npm run build && node checks/first-use.mjs --bitwarden` | Exactly three destinations; saved shortcut and region survive reload; user-confirmed removal; a separate browser page loads the official Bitwarden vault. Omit `--bitwarden` for an offline run. |
| Local native engine and MCP | `node checks/engine-live.mjs --opencode --worker` | Native capability discovery, operator-selected project configuration, versioned publication/readback, worker authorization and n8n volume persistence after container replacement. |
| External changes and controls | `node checks/n8n-live.mjs` | A disposable n8n server changes independently of the UI. Compare actual workflow and execution versions, native Run/Retry/Stop controls, artifacts, errors and projected dates with the installed scheduler. |
| Authoring and rollback | `node checks/author-proof.mjs --fixture-codex` | A deterministic model answer goes through the normal draft, diff, native test, authorization, monitor and rollback paths. The disposable n8n scheduler produces a real execution. A changed external revision blocks the stale operation. |
| Worker handoff | `node checks/workers-n8n.mjs` | n8n runs a worker workflow with native waits and batches. The Hub records the exact answer and receipt, leaving n8n responsible for the next step. |
| Mixed batch across restart | [`node checks/batch/run.mjs`](../checks/batch/README.md) | An actual n8n workflow, isolated browser and restarted Hub; included, failed and retained items are checked individually. |
| Calendar in the browser | `node checks/calendar-browser.mjs` | Production FullCalendar views, search, creation, recurrence, import/export, overlays and keyboard interaction. Build first. |
| Google sync | `node --test checks/google.test.mjs checks/calendar.test.mjs` | Controlled HTTP fixtures for PKCE, token scope, pagination, stale/missing sync tokens, ETags, offline edits, checkpoint-before-write and ambiguous remote outcomes. |
| macOS lifetime | [Native setup and tests](../mac/README.md) | The service and the native window have independent lifetimes. Native checks require a graphical login session. |

### What requires an account

- Live Codex generation uses the signed-in operator's CLI. The account used during development reported a usage limit. The deterministic model response and the offline CLI transport checks do **not** establish that a live model generated the tested draft.
- A production n8n owner must grant the Hub and the selected MCP client access. The disposable engine proofs create their own temporary owner.
- Google fixtures cannot establish consent for a person's private calendar. Real OAuth requires their desktop client configuration and browser approval. Bitwarden tests establish the official web handoff; only the person who unlocks the vault can verify a private item's contents and autofill.

### Screens

[Passwords: empty local workspace](screenshots/passwords.png). Capture from the built application with `HUB_SCREENSHOT_DIR=docs/screenshots node checks/first-use.mjs`. No real account, vault item, calendar event or API key is shown.
