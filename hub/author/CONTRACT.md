# Authoring API

The Hub UI calls `authorRoute({ method, path, body, directory, query, emit })` from
`hub/author/service.mjs`. `query` is a `URLSearchParams`, and `directory` is the
Hub data directory. The route requires the UI role on the Hub server. Unmatched
paths return `undefined`. Service errors carry `status`, `code`, and `message`;
the Hub returns that status and `{ error: message, code }` over HTTP.

| Method and path | Body | Response |
| --- | --- | --- |
| `GET /api/author` | — | `{ requests, capabilities }` |
| `POST /api/author` | `{ request, criteria: string[], workflowId? }` | Request detail, status `requested` |
| `GET /api/author/:id` | — | Request detail |
| `POST /api/author/:id/draft` | — | Request detail with newly generated draft |
| `POST /api/author/:id/test` | `{ revision }` | Request detail with native execution evidence |
| `POST /api/author/:id/publish` | `{ revision, approved: true, strategy? }` | Publication evidence. Use `"sibling"` for an inactive existing workflow and `"dual-run-sibling"` for an active one. |
| `POST /api/author/:id/rollback` | `{ revision, approved: true }` | Request detail with rollback evidence |
| `POST /api/author/:id/monitor` | — | Request detail with a fresh published-workflow inspection |
| `POST /api/author/:id/repair` | `{ request?, criteria?: string[] }` | **New** request with a proposed draft linked to its parent and any additional criteria appended |

`capabilities` is `{ configured, isolated: true, nodeTypes, publicationTarget, reason }`.
`isolated` describes Studio tests. `publicationTarget` is `"production"`,
`"fixture"`, or `null`. Requests may still be recorded before publication is
configured.

Request detail:

```js
{
  id, request, criteria, workflowId, parentId, status, createdAt, updatedAt,
  draft: null || { revision, summary, workflow, checks, untestedCriteria, cases, validation, boundaries, publicationMode, baselineActive, createdAt },
  diff: null || { added, removed, changed }, // arrays of { path, before?, after? }
  test: null || { revision, passed, executionId, testedAt, method, checks, cases, diagnostic, instanceId },
  publication: null || { revision, workflowId, draftRevision, nativeVersionId, publishedAt, strategy, previousWorkflowId, operationId },
  rollback: null || { revision, workflowId, rolledBackAt, operationId },
  monitor: null || { checkedAt, health, drifted, executions },
  recovery?, // { action, operationId, workflowId, workflowName, nativeVersionId, message }
}
```

Absent identities are `null`. Draft and test checks identify a criterion by its
1-based `criterion` index. A draft check has `{ criterion, case, node, field,
expected, item, output }`; a test check adds `actual` (when present) and
`passed`. `field` is a path array, e.g. `["summary", "severity"]`.
`untestedCriteria` lists `{ criterion, text }` for criteria that need manual
review, such as schedule cadence. A passing native test compares the draft's
assertions with real node outputs; it does not certify the meaning of the
original prose. Review the assertions along with the diff.

States: `requested`, `drafted`, `tested`, `test_failed`, `published`,
`rolled_back`, or `recovery_required` (a native write could not be verified).
`monitor.health` is `healthy`, `failing`, `drifted`, or `no_executions`.
Executions have `{ id, status, startedAt, stoppedAt }`. A repair collects
monitor evidence and makes a separate draft. It follows the same test and
revision-bound publication process.

Use `draft.revision` for test and publish; use `publication.revision` for
rollback. The confirmation body is required for both native publication and
rollback. A request targeting an existing workflow has `draft.publicationMode`
equal to `sibling`. If `draft.baselineActive` is true, show a separate,
explicit dual-run confirmation explaining that both workflows will be active.
Submit `dual-run-sibling` only when the operator selects that intent.
Rollback unpublishes the publication created by Hub. A `409` means the submitted revision, request state, or n8n version
changed; refresh the request and review the current state. Draft, test, publish,
rollback, and repair requests wait for the operation result. Disable repeated
actions while a request is pending.

Studio generates and validates the native graph and runs fixture cases using
fresh, network-disabled n8n containers. `draft.boundaries` identifies replaced
triggers, fixture HTTP routes, simulated integrations, and untestable nodes.
The Hub rejects positive evidence unless every case attests a distinct
runtime from the publication container. See [the Studio contract](../studio/CONTRACT.md).
Monitor loads recent executions of the published workflow on demand.

## Host configuration

- `HUB_AUTHOR_N8N_URL`: the new dedicated engine's `http://127.0.0.1:<port>` address.
- `HUB_AUTHOR_N8N_CONTAINER=automation-hub-engine-local-n8n-1`: the exact
  container from the [engine setup](../../engine/README.md). Author checks
  the local Docker context, Compose project/service, exclusive loopback port,
  and Compose-bound `automation-hub-engine-local_data` volume. The data
  binding survives a normal container replacement using the same volume.
  A fixture container instead needs an `automation-hub-author-*` name and
  the label `com.automation-hub.author.isolated=true`.
- `HUB_AUTHOR_N8N_API_KEY`: a key separate from the observation or MCP key,
  sourced from the dedicated production engine for production. Scopes:
  `workflow:create`, `workflow:read`, `workflow:delete`,
  `workflow:activate`, `workflow:deactivate`, `execution:list`, `execution:read`.
- `codex` and `docker` must be available on the Hub host. The Codex CLI uses the
  host's local ChatGPT login. `HUB_AUTHOR_CODEX_BIN` can select a specific
  CLI executable. No npm dependencies are required.

Studio follows the official n8n [workflow lifecycle and node configuration
skills](https://github.com/n8n-io/skills), compiles a native graph with the
installed SDK, and tests it with the native execution CLI. The Hub uses
the n8n public API to create, publish, inspect and unpublish reviewed versions.

The Hub checks native revisions before mutation and on readback, and publishes
a specific native version. An existing workflow is only a baseline for a
separate sibling, so publication never overwrites an original draft or deactivates
its trigger. The n8n
unpublish endpoint does not accept a conditional revision, so a concurrent
external edit after the last rollback check can still race on the
Hub-created workflow. An ambiguous native write is recorded as
`recovery_required` and blocks native retries through the request. Use the
operation ID, workflow name and native version in recovery evidence to check
what happened on the publication instance.

Run `node checks/author-proof.mjs` to reproduce the lifecycle. It creates its
own disposable publication target and Studio test containers with private
state; preconfigured n8n targets are never used. The pinned local n8n image
must be available to Docker.
`node checks/author-proof.mjs --fixture-codex` uses a deterministic model
response from a private loopback fixture through the real Codex CLI, then
runs the same Studio and n8n lifecycle; it does not verify model quality.
The proof writes local evidence under `.data/author-fixture/`
and removes the disposable publication container.
