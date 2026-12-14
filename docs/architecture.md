# How Automation Hub works

| Owner | Responsibility | What to check |
| --- | --- | --- |
| n8n | Triggers, schedules, published workflows and execution histories | The executed version, run ID and node output |
| Hub observer | Read-only inventory and time-stamped evidence | A fresh observation for the selected connection |
| Studio and enrolled authors | Requests, proposed edits and isolated tests | Passing evidence for the current revision and operator approval |
| Worker runtime | Individually scoped steps and durable checkpoints | The item ID and its last recorded attempt |
| Reporting client | A filtered view of changes | The receiver’s acknowledgment and replay position |

A successful n8n run describes the engine’s result. Confirm an external delivery with the destination’s record.

## Follow an execution

The observer reads the configured n8n instance through supported interfaces. It checks the installed API capabilities and, if configured, the native MCP tools. It correlates runs with workflows by instance and provider ID. Workflow list, saved version, published version and execution-specific graph are separate reads. A selected execution is never drawn using today's graph as a substitute.

Overlapping requests for the same workflow, version or execution share one in-flight read per connection. A later request reads again. The local service retains bounded redacted observations and timestamps, UI preferences, operation receipts and an append-only replay feed in private SQLite databases. If n8n disconnects, cached evidence is labeled with its original observation time and controls are withheld. A missing or partial response is not evidence that a run was canceled. Upcoming times are projections from supported static triggers; n8n remains the scheduler.

The native window verifies a fresh HMAC challenge before opening the loopback service. The UI, enrolled authors, reporting client and scoped worker runtime each have their own credentials. The Hub keeps the n8n connection keys on the service host. `~/Library/Application Support/Automation Hub Next` is independent of the previous installation. A per-user LaunchAgent owns the observer, not the window.

## Review a change

Studio presents draft changes separately from the n8n library. The private authoring service records a request, acceptance criteria, revision, diff, isolated native execution evidence and specific publication authority. Codex does not receive the publication key. A changed baseline or ambiguous write requires reconciliation. Repair requests preserve the previous record. See the [authoring contract](../hub/author/CONTRACT.md).

The running Hub shares compact summaries between the Studio library and activity view. Saving a request, changing a diagnostic or stopping the service invalidates these summaries. Provider permissions and detailed evidence are checked on each read.

## Follow a worker

Workers execute bounded steps called by n8n. An immutable run/item identity and a revision fence duplicate deliveries. Human answers belong to a single current item checkpoint. Native n8n batching, waits and retries control progression; the Hub records receipts and evidence rather than scheduling a second workflow. [Worker contract](../hub/workers/CONTRACT.md).

The **recorded sample** is an explicit separate source. Its graphs, outputs and execution versions come from an isolated n8n instance. Sample requests cannot run a workflow, call a live integration, seed the live inventory or publish activity to the live reporting feed.

## Design and implementation references

- [n8n's native canvas](https://docs.n8n.io/build-your-first-workflow/) provides the source geometry, port relationships and execution semantics. Workflow editing stays there.
- [Things' sidebar and Quick Find](https://culturedcode.com/things/features/) and [GitHub Desktop's review layout](https://desktop.github.com/) informed the persistent collection and contextual inspector. Selecting evidence keeps its parent workflow in view.
- [React Flow's viewport API](https://reactflow.dev/api-reference/react-flow) was considered for navigation and large canvases. The Hub's viewer uses the native n8n layout with React and SVG; it does not need a second editing model.
- [Activepieces](https://github.com/activepieces/activepieces/tree/ca29079c604c38db8e668acd0cb8a3bbf2657843) and [LangGraph](https://github.com/langchain-ai/langgraph/tree/02f2c2e6c992ffccce9e9129781fdd04f015c6fa) informed the comparison of waitpoints and recovery. Neither is required: n8n already owns those workflow transitions.

See [the observer contract](../hub/n8n/CONTRACT.md), [event replay](reporting.md), and [the macOS launcher](../mac/README.md).

### Provider controls

The operator may grant controls separately for the current published version. The Hub binds the grant to the provider, engine, version and definition. Commands share the operator's per-workflow exclusion and use the existing event database for durable receipts. A restart can deliver a pending receipt without repeating the native effect.

The native HTTP API can return identical timestamps and version IDs after a manual publish and unpublish. On the pinned engine the Hub checks the two most recent publication events with a fixed read-only query in the attested container. No input, output or credential values are queried. An unavailable or changed event record prevents automatic restoration. All effects use the native API or MCP. See [the control contract](../hub/author/PROVIDERS.md#optional-live-controls).
