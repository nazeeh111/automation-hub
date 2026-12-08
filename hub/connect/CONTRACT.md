# Connect local n8n

Import `connectRoute` from `hub/connect/service.mjs`. Dispatch the existing
authenticated `/api/connect/*` routes with `{ path, method, body, directory,
role }`; `directory` is the Hub data directory and `role` must be `ui`. The
function returns a JSON-compatible object or throws a public `{ status, code }`
error in the Hub service convention. Unknown operations return `undefined`.

- `GET /api/connect/status` discovers the managed Compose engine and returns an
  opaque `revision`, `state`, and (only after Docker verification) `editorUrl`.
  States: `ready`, `unavailable`, `configured`, `restart_required`.
- `POST /api/connect/save` accepts `{ revision, readKey, publicationKey?,
  mcpToken? }`. It checks the same deployment and settings revision, verifies
  credentials on the attested loopback origin, and saves once. A competing
  writer or stale revision gets `409`. A successful save returns
  `{ state: "restart_required", restartRequired: true }`. Responses never
  contain credentials.

The UI owner can default-import `ConnectN8n` from `hub/connect/ConnectN8n.jsx`
and render `<ConnectN8n api={api} onConnected={callback} />`. `api` is the
ordinary authenticated Hub API function. The optional callback receives the
save receipt, which does **not** indicate that the running process has loaded the
credentials. Leave the surface mounted to display the restart handoff.

macOS uses its existing launcher lifecycle: `bash mac/hub stop` followed by
`bash mac/hub open`. The existing startup loader reads `service.env`; the
wizard does not change live process settings, restart n8n, or start/stop the
Hub. In development, restart the Hub with its private `service.env` (for
example, using Node's existing `--env-file` entry point).
