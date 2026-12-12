# Connect local n8n

Import `connectRoute` from `hub/connect/service.mjs`. Dispatch the existing
authenticated `/api/connect/*` routes with `{ path, method, body, directory,
role, isReservedCredential }`; `directory` is the Hub data directory and `role` must be `ui`. The
function returns a JSON-compatible object or throws a public `{ status, code }`
error in the Hub service convention. Unknown operations return `undefined`.
For every write the dispatcher must supply an async `isReservedCredential(token)`
check covering all Hub roles and enrolled providers. Missing checks block writes
before any credential is sent. The Mac startup loader records which entries it
loaded from the private file. An inherited key remains operator-managed even if
its value matches that file.

- `GET /api/connect/status` discovers the managed Compose engine and returns an
  opaque `revision`, `state`, and (only after Docker verification) `editorUrl`.
  States: `ready`, `unavailable`, `configured`, `restart_required`.
- `POST /api/connect/save` accepts `{ revision, readKey }`. It checks the same
  deployment and settings revision, verifies read access on the attested
  loopback origin, and saves once. A competing
  writer or stale revision gets `409`. A successful save returns
  `{ state: "restart_required", restartRequired: true }`. Responses never
  contain credentials.

- `GET /api/connect/mcp` reports setup status and an opaque revision for the
  managed loopback engine used by the active read-only observer.
  `POST /api/connect/mcp` accepts `{ revision, mcpToken }`. Setup verifies the
  observer’s read scopes and opens a native MCP session to list tools, then
  saves only `HUB_N8N_MCP_TOKEN`. Restart the Hub to load it. Replace a saved
  token after rotating it in n8n. Token rotation in n8n revokes the previous
  token wherever it was reused. No MCP tool is invoked by setup.

The n8n account and instance settings govern direct MCP access. Native
`search_workflows` can return previews of workflows visible to that account
even when the workflows are not exposed for fuller access. Hub author grants
and the Hub’s Run controls govern actions through the Hub.

For live Connection settings, render `<ConnectionSettings api={api}
resource={inventory} />` from `hub/connect/ConnectionSettings.jsx`, where
`api` is the authenticated Hub API function and `inventory` is the shared
`/api/n8n` resource. Scope diagnostics describe operations from the existing
discovery result. Worker and authoring setup use their existing checks on
demand. Backup and restore instructions do not inspect local snapshots.

`GET /api/deployment` is UI-role-only on the loopback operator Hub. It returns
`{ deployment: "local" }` for the default service. The remote worker host
supplies `{ deployment: "remote", runtime, observedAt, monthlyEstimate }`.
`runtime` reports the in-process HTTPS listener and the current Hub worker
recovery state. It is not an external TLS reachability or native execution
check. `monthlyEstimate` is `{ currency, amount }` from the optional remote
environment settings, or `null` if absent/invalid. It is not provider billing.
The TLS worker gateway does not forward this route.

`GET /api/reporting` returns UI-role-only receiver settings, delivery status
and the local summary command. It never returns the receiver token.
`POST /api/reporting` accepts `{action, revision}`, plus `{url, token}` for
`save` or `{url, approved: true}` for `enable`. `disable` stops delivery
and retains its checkpoint. Use the exact saved URL and revision to enable;
a stale or unapproved action returns 409. The two reporting previews use
the existing `/api/summary` and `/api/events?view=grokbot` projections.

For a standalone wizard, render `<ConnectN8n api={api}
onConnected={callback} />` from `hub/connect/ConnectN8n.jsx`. The optional
callback receives the save receipt, which does **not** indicate that the
running process has loaded the credentials. Leave the wizard mounted to
display the restart handoff.

macOS uses its existing launcher lifecycle: quit the open Hub window, then run
`bash mac/hub stop` followed by `bash mac/hub open` from the checkout. The
existing startup loader reads `service.env`; the
wizard does not change live process settings, restart n8n, or start/stop the
Hub. In development, restart the Hub with its private `service.env` (for
example, using Node's existing `--env-file` entry point).

Docker supplies the native editor URL before the wizard accepts a key. n8n
API discovery verifies exactly the workflow and execution list/read scopes.
Read-only Public API requests check both lists. Use the native n8n editor to
manage workflows, executions, owner setup, and keys.
If the running image matches the exact pinned Compose digest, first setup
records `HUB_N8N_SCHEDULE_VERSION=2.50.9` for the workflow detail’s native
interval projections.
Any operator value is preserved; unknown versions leave the setting unset.
The native app’s install-time editor port must match the Compose port to open
the owner setup link in the browser.
Initial setup preserves existing credentials. For an already loaded read or publication key, a status reply with `canReplace: true` allows an explicit `replace: true` alongside its key and revision. Key replacement requires the same verified managed target in the service and its owner-only settings. Unverified targets, externally supplied keys, duplicate assignments, changed settings and local Hub tokens are refused. Only the selected entry changes. Verify after restarting, then revoke the old key in n8n. MCP token replacement uses the existing MCP form.

Verification:

- `node --test checks/connect.test.mjs`
- `npm run build && node checks/connect-ui.mjs` (fresh launch, Automations
  navigation and connection setup, including a phone-width viewport; uses a
  disposable Hub with fixture responses).
- `node checks/connect-live.mjs` (requires a local Docker socket and the cached
  managed n8n image; uses a random Compose project, port, volume, and private
  Hub directory; verifies healthy workflow, graph, schedule and execution
  detail reads after the macOS startup loader runs in a new process). Add
  `--browser` after building to open the same workflow and run in the visualizer.
