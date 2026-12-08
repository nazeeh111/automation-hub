# Ownership and storage

| Owner | Responsibilities |
| --- | --- |
| Docker n8n | Workflow graphs and revisions, credentials used by nodes, triggers, schedules, native waits, retries and executions. The Hub observes the configured instance; it does not copy its scheduler. |
| Codex / OpenCode | Propose and inspect a change against criteria using the installed n8n capabilities. A draft is separate from permission to publish or operate a live workflow. |
| Local Hub service | Approval and operation records, per-item worker receipts, calendar data, vault shortcuts and a redacted event feed. Runs on loopback under the logged-in user. |
| macOS window | Displays the local service in a native window. The window and service have independent lifetimes. Bitwarden and external account consent open in their own clients. |
| Bitwarden | Vault encryption, unlocking, login sessions and autofill. Only item links and user-chosen labels are stored in Hub. |

The new default application directory is `~/Library/Application Support/Automation Hub Next`. Each installation gets separate tokens for the window, reporting and runtime workers. The service obtains an exclusive SQLite lease before opening that directory. The native window challenges the service before sending its UI credential. Browser launch fragments are removed before API access; the HTTP listener rejects foreign origins. Integration credentials are provisioned separately from the client bundle.

The previous Hub and its Application Support directory are a separate installation. The rebuild does not interpret historical records as new requests, resume an old submission, transfer a vault secret, or attach to a fixture automatically.

## Integration contracts

- [Engine setup, MCP and official skills](../engine/README.md)
- [Authoring, diff, test and publication](../hub/author/CONTRACT.md)
- [Discovery, versions, results and controls](../hub/n8n/CONTRACT.md)
- [Worker permissions and per-item recovery](../hub/workers/CONTRACT.md)
- [Authenticated reporting](reporting.md)
- [Native launch and service lifecycle](../mac/README.md)

## Why n8n is the only workflow engine

n8n's [native MCP](https://docs.n8n.io/advanced-ai/accessing-n8n-mcp-server/) and [public API](https://docs.n8n.io/api/) locate workflows and runs at their source. [Activepieces](https://github.com/activepieces/activepieces/tree/ca29079c604c38db8e668acd0cb8a3bbf2657843) is a useful comparison for durable waitpoints and explicit retry strategies. Adding its engine, or [LangGraph checkpoints](https://github.com/langchain-ai/langgraph/tree/02f2c2e6c992ffccce9e9129781fdd04f015c6fa), would introduce another owner of scheduling or run progress. Neither is a dependency. Installed capability probes and execution receipts determine what the UI offers; an upstream feature list alone is insufficient.
