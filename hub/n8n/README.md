# n8n connection

Automation Hub observes the configured n8n instance automatically, even when the interface is closed and the Hub service is running. It polls the Public API every 15 seconds under normal conditions, backs off on failed reads, and projects workflow/version/run records and native schedules. Open a workflow or execution in n8n to see data behind n8n's own access controls.

While the window is visible, a selected active execution refreshes every five seconds. A finished execution refreshes once a minute, with its workflow history refreshed every 30 seconds. Use **Refresh** to check immediately. The window pauses that polling when hidden and refreshes on return. Closing the window leaves the independent n8n observer running.

## Configure the Hub process

| Environment setting | Purpose |
| --- | --- |
| `HUB_N8N_URL` | Exact n8n base URL, including its installation subpath if any. HTTPS, or HTTP on `127.0.0.1`/`localhost`. |
| `HUB_N8N_API_KEY` | Key created in n8n's Public API settings. Allow only the necessary workflow list/read and execution list/read scopes. |
| `HUB_N8N_INSTANCE_ID` | Set a unique, stable identifier for this n8n deployment; keep it when changing its URL. With no explicit ID, the connection is scoped to its canonical URL. Use a new ID for a different n8n deployment. |
| `HUB_N8N_MCP_TOKEN` | Optional separate access token from **Settings → Instance-level MCP → Connect → API key**. Enable MCP access for a workflow in n8n to make it available for manual/production runs. |
| `HUB_N8N_CONTROLS=1` | Opt in to confirmed controls. For Publish/Unpublish and Stop/Retry, supply the corresponding Public API scopes; the Hub checks key capabilities against n8n before dispatch. |
| `HUB_N8N_TIMEZONE` | Supply the configured n8n instance timezone when workflows inherit it. The Hub otherwise requires a known timezone from the workflow. |
| `HUB_N8N_SCHEDULE_VERSION=2.50.9` | Set when the instance runs the verified schedule implementation. This enables projecting native fixed interval rules whose second/minute fields n8n derives from workflow and node IDs. Static cron and seconds rules do not depend on this setting. |

Inject credentials through a private process environment. Tokens are not read from browser requests, written to the Hub database, or sent back to the UI. The trusted process configuration selects the destination; redirects are rejected. Runtime checks use `GET /api/v1/discover` for available operations and scopes. On older instances the installed Swagger schema identifies route support only; the Hub doesn't infer write authority from schema availability. Native MCP uses Streamable HTTP and `tools/list` at `/mcp-server/http`; it doesn't use an editor session or workflow webhook as a fallback.

## Observation coverage

- The inventory and run list are bounded and paginate native cursor collections; `coverage` exposes partial or unavailable reads. A complete workflow omission means the workflow is no longer visible to the current credential, regardless of whether it was removed or access changed. Run absence is never treated as a cancellation.
- The run monitor reads `running`, `new` (n8n's queued state), and `waiting` separately. An empty unfiltered history does not demonstrate that nothing is running. The monitor reports the timestamp and completeness of each status query; a failed read retains its prior observations as last known. Each active status query reads at most two pages per poll. Failures exponentially back off to two minutes; a rate limit also delays the other polling reads.
- The pinned n8n release can omit creation time and version from execution lists. The observer fills these from a bounded set of single-execution metadata reads and reuses the values for the same run. The monitor can still report status when a creation time or executed version is unavailable.
- Draft, published version, execution snapshot, and retained history are distinct. A workflow's schedules use the live version when available. Projected calendar dates aren't execution evidence. Computation supports five- or six-field static cron with named months and weekdays, time zones, seconds, lists/ranges/steps, plus supported fixed intervals. Dynamic values, unknown time zones, legacy trigger formats, and intervals requiring n8n's private recurrence state produce unavailable or partial coverage.
- The authenticated execution view uses the execution snapshot and saved node attempts: native timestamps, durations, output counts, redacted errors and observed input provenance. While a run is active, n8n may return no node data. The workflow's structure alone does not identify which nodes ran or branches were taken. Binary bytes, raw HTTP data, credentials, and private provider URLs stay in n8n. Execution and workflow labels never enter the reporter ledger.
- A bounded local cache retains the last verified inventory, run observations, and recently viewed workflow, version and execution projections. Workflow graph, execution history, and version history keep separate observation times, so a failed history request does not erase the last successful one. Offline restart retains those times and disables controls; native 404s do not fall back to cached details. The cache does not store raw workflow/execution bodies. Upgrade removes legacy output previews and artifact metadata whose snapshot identity cannot be reverified from the cached projection.
- Run and Retry save an intent fingerprint before calling n8n. Retry also sends the command ID to n8n as `Idempotency-Key`. Hub receipts are retained beyond n8n's 12-hour idempotency window. A repeated command ID replays the Hub receipt, and a transport failure or interrupted dispatch leaves `needs_reconciliation`. Open **Needs you** and check the native execution history and destination. **Mark reviewed** records that check without changing the recorded outcome or replaying the request. The same target stays blocked until review.

## Verification

```sh
node --test checks/n8n.test.mjs checks/telemetry.test.mjs checks/telemetry-review.test.mjs
node checks/n8n-live.mjs
```

The live check requires Docker and the official `docker.n8n.io/n8nio/n8n:2.50.9` image. It creates an isolated n8n instance on a dynamic loopback port, sets up an owner and ephemeral credentials in memory, runs its own workflow fixtures, and removes only its own container. No production editor endpoints are used: the check uses the disposable editor only to create fixture credentials and enable MCP. There are no extra project dependencies.

The check records how long the automatic observer takes to discover an externally created workflow, version change and native execution, without calling the Hub refresh endpoint. To include the rendered production UI and regenerate `docs/screenshots/n8n-workflow-live.png` and `docs/screenshots/n8n-execution-live.png`, build first and run `node checks/n8n-live.mjs --screenshots` with the project's Playwright browser installed. This mode checks inventory/detail auto-refresh, graph nodes and edges, published/executed versions, status, output count and artifact metadata before writing the synthetic screenshots.

On the pinned image, a verification run observed external creation, publication/version change, tag assignment and execution success in 14.5–14.9 seconds each. The native Retry endpoint replayed the same execution ID when called again with the Hub command's idempotency key and unchanged body. After the fixture stopped, an observer restart restored the original inventory and inspected graph, version and execution evidence without enabling controls.

## References

- [n8n API reference](https://docs.n8n.io/api/) and [installed API playground](https://docs.n8n.io/connect/n8n-api/use-an-api-playground/)
- [n8n Public API idempotency](https://docs.n8n.io/connect/n8n-api/idempotency/)
- [n8n native MCP configuration](https://docs.n8n.io/connect/connect-to-n8n-mcp-server/) and [tools reference](https://docs.n8n.io/connect/connect-to-n8n-mcp-server/mcp-server-tools-reference/)
- [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [n8n Schedule Trigger](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.scheduletrigger/) and [the verified rule implementation](https://github.com/n8n-io/n8n/blob/n8n%402.50.9/packages/nodes-base/nodes/Schedule/GenericFunctions.ts)
- [Self-host n8n in Docker](https://docs.n8n.io/hosting/installation/docker/)
