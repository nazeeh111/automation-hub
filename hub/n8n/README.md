# n8n connection

Automation Hub observes the configured n8n instance automatically. It polls the Public API every 15 seconds, discovers the workflows the API key may see, and projects workflow/version/run records and native schedules. Open a workflow or execution in n8n to see data behind n8n's own access controls.

## Configure the Hub process

| Environment setting | Purpose |
| --- | --- |
| `HUB_N8N_URL` | Exact n8n base URL, including its installation subpath if any. HTTPS, or HTTP on `127.0.0.1`/`localhost`. |
| `HUB_N8N_API_KEY` | Key created in n8n's Public API settings. Allow only the necessary workflow list/read and execution list/read scopes. |
| `HUB_N8N_INSTANCE_ID` | Set a unique, stable identifier for this n8n deployment; keep it when changing its URL. With no explicit ID, the connection is scoped to its canonical URL. Use a new ID for a different n8n deployment. |
| `HUB_N8N_MCP_TOKEN` | Optional separate access token from **Settings → Instance-level MCP → Connect → API key**. Enable MCP access for a workflow in n8n to make it available for manual/production runs. |
| `HUB_N8N_CONTROLS=1` | Opt in to confirmed controls. For Publish/Unpublish and Stop/Retry, supply the corresponding Public API scopes; the Hub checks key capabilities against n8n before dispatch. |
| `HUB_N8N_TIMEZONE` | Supply the configured n8n instance timezone when workflows inherit it. The Hub otherwise requires a known timezone from the workflow. |
| `HUB_N8N_SCHEDULE_VERSION=2.49.8` | Set when the instance runs the verified schedule implementation. This enables projecting native fixed interval rules whose second/minute fields n8n derives from workflow and node IDs. Static cron and seconds rules do not depend on this setting. |

Inject credentials through a private process environment. Tokens are not read from browser requests, written to the Hub database, or sent back to the UI. The trusted process configuration selects the destination; redirects are rejected. Runtime checks use `GET /api/v1/discover` for available operations and scopes. On older instances the installed Swagger schema identifies route support only; the Hub doesn't infer write authority from schema availability. Native MCP uses Streamable HTTP and `tools/list` at `/mcp-server/http`; it doesn't use an editor session or workflow webhook as a fallback.

## Observation coverage

- The inventory and run list are bounded and paginate native cursor collections; `coverage` exposes partial or unavailable reads. A complete workflow omission means the workflow is no longer visible to the current credential, regardless of whether it was removed or access changed. Run absence is never treated as a cancellation.
- Draft, published version, execution snapshot, and retained history are distinct. A workflow's schedules use the live version when available. Projected calendar dates aren't execution evidence. Computation supports five- or six-field static cron with named months and weekdays, time zones, seconds, lists/ranges/steps, plus supported fixed intervals. Dynamic values, unknown time zones, legacy trigger formats, and intervals requiring n8n's private recurrence state produce unavailable or partial coverage.
- The Hub's authenticated execution view exposes safe bounded projections. It respects upstream redaction; binary bytes, raw HTTP data, credentials, and private provider URLs stay in n8n. Execution and workflow labels never enter the reporter ledger.
- Run and Retry save an intent fingerprint before calling n8n. A repeated command ID replays its receipt. A transport failure or interrupted dispatch leaves a `needs_reconciliation` receipt. Review the native execution history before deciding whether to execute again.

## Verification

```sh
node --test checks/n8n.test.mjs
node checks/n8n-live.mjs
```

The live check requires Docker and the official `docker.n8n.io/n8nio/n8n:2.49.8` image. It creates an isolated n8n instance on a dynamic loopback port, sets up an owner and ephemeral credentials in memory, runs its own workflow fixtures, and removes only its own container. No production editor endpoints are used: the check uses the disposable editor only to create fixture credentials and enable MCP. There are no extra project dependencies.

The check records how long the automatic observer takes to discover an externally created workflow, version change and native execution, without calling the Hub refresh endpoint. To include the rendered production UI and regenerate `docs/screenshots/n8n-workflow-live.png` and `docs/screenshots/n8n-execution-live.png`, build first and run `node checks/n8n-live.mjs --screenshots` with the project's Playwright browser installed. This mode checks inventory/detail auto-refresh, graph nodes and edges, published/executed versions, status, output count and artifact metadata before writing the synthetic screenshots.

## References

- [n8n API reference](https://docs.n8n.io/api/) and [installed API playground](https://docs.n8n.io/connect/n8n-api/use-an-api-playground/)
- [n8n native MCP configuration](https://docs.n8n.io/connect/connect-to-n8n-mcp-server/) and [tools reference](https://docs.n8n.io/connect/connect-to-n8n-mcp-server/mcp-server-tools-reference/)
- [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [n8n Schedule Trigger](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.scheduletrigger/) and [the verified rule implementation](https://github.com/n8n-io/n8n/blob/n8n%402.49.8/packages/nodes-base/nodes/Schedule/GenericFunctions.ts)
- [Self-host n8n in Docker](https://docs.n8n.io/hosting/installation/docker/)
