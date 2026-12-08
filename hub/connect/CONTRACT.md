# Connect local n8n

Import `connectRoute` from `hub/connect/service.mjs`. Dispatch the existing
authenticated `/api/connect/*` routes with `{ path, method, body, directory,
role }`; `directory` is the Hub data directory and `role` must be `ui`. The
function returns a JSON-compatible object or throws a public `{ status, code }`
error in the Hub service convention. Unknown operations return `undefined`.

- `GET /api/connect/status` discovers the managed Compose engine and returns an
  opaque `revision`, `state`, and (only after Docker verification) `editorUrl`.
  States: `ready`, `unavailable`, `configured`, `restart_required`.
- `POST /api/connect/save` accepts `{ revision, readKey }`. It checks the same
  deployment and settings revision, verifies read access on the attested
  loopback origin, and saves once. A competing
  writer or stale revision gets `409`. A successful save returns
  `{ state: "restart_required", restartRequired: true }`. Responses never
  contain credentials.

The UI owner can default-import `ConnectN8n` from `hub/connect/ConnectN8n.jsx`
and render `<ConnectN8n api={api} onConnected={callback} />`. `api` is the
ordinary authenticated Hub API function. The optional callback receives the
save receipt, which does **not** indicate that the running process has loaded the
credentials. Leave the surface mounted to display the restart handoff.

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
records `HUB_N8N_SCHEDULE_VERSION=2.49.8` for the workflow detail’s native
interval projections.
Any operator value is preserved; unknown versions leave the setting unset.
The native app’s install-time editor port must match the Compose port to open
the owner setup link in the browser.
The wizard never rewrites existing operator credentials or unrelated settings.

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
