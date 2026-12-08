# Authoring API

The Hub UI calls `authorRoute({ method, path, body, directory, query, emit })` from
`hub/author/service.mjs`. `query` is a `URLSearchParams`, and `directory` is the
Hub data directory. The route requires the UI role on the Hub server. Unmatched
paths return `undefined`. Service errors carry `status`, `code`, and `message`;
the Hub returns that status and `{ error: message, code }` over HTTP.

| Method and path | Body | Response |
| --- | --- | --- |
| `GET /api/author` | — | `{ requests, capabilities }` |
| `GET /api/author?view=library&limit=30&q=&cursor=` | — | Sidebar `{ requests, nextCursor }`; no Studio or publication-engine discovery |
| `GET /api/author?view=capabilities` | — | `{ capabilities }` for the authoring surface |
| `POST /api/author` | `{ id?, request, criteria: string[], workflowId?, build?: { operationId } }` | Save the request, optionally queue **Build and test** in the same action |
| `GET /api/author/:id` | — | Request detail |
| `POST /api/author/:id/build` | `{ operationId, retryOf? }` | Queue **Build and test**, or retry a named previous operation |
| `POST /api/author/:id/cancel` | `{ operationId }` | Cancel the exact queued/running build |
| `POST /api/author/:id/draft` | — | Request detail with newly generated draft |
| `POST /api/author/:id/test` | `{ revision }` | Request detail with native execution evidence |
| `POST /api/author/:id/publish` | `{ revision, approved: true, strategy? }` | Publication evidence. Use `"sibling"` for an inactive original, or explicitly select `"cutover"` or `"dual-run-sibling"` for an active original. |
| `POST /api/author/:id/rollback` | `{ revision, approved: true }` | Request detail with rollback evidence |
| `POST /api/author/:id/reconcile` | `{ operationId, revision, approved: true, restoreOriginal?: true }` | Rechecks and resumes the recorded operation. When `recovery.canRestoreOriginal` is true, explicit `restoreOriginal: true` abandons cutover and restores the reviewed original. |
| `POST /api/author/:id/monitor` | — | Request detail with a fresh published-workflow inspection |
| `POST /api/author/:id/repair` | `{ id, build: { operationId }, request?, criteria?: string[] }` | **New** request with its build queued, linked to its parent and any additional criteria appended |

`capabilities` is `{ configured, publicationReady, cutoverReady, isolated: true, engineVersion?, publicationTarget, reason? }`.
`configured` means both publication and Studio are ready. The Hub can manage
an existing publication when `publicationReady` is true even if Studio is unavailable.
`isolated` describes Studio tests. `publicationTarget` is `"production"`,
`"fixture"`, or `null`. Requests may still be recorded before publication is
configured.

`cutoverReady` requires a pinned single-main n8n instance whose API waits for
trigger teardown on unpublish. Enable it on the managed engine with
`HUB_ENGINE_PUBLICATION_OUTBOX=false` in the Compose environment. With the
default outbox publication service, an inactive workflow readback alone does
not attest trigger teardown.

Library rows contain `{ id, request, title, status, createdAt, checkedAt,
publishedWorkflowId, operation }`, where `operation` is `null` or
`{ id, state, phase }`. No draft, graph, criteria, test output, or error
payload is returned. Search `q` matches saved titles and request text
case-insensitively. The library orders by newest `createdAt`, with request ID
as a stable tie-breaker; reuse `nextCursor` with the same search until it is
`null`. The default page size is 30 and the maximum is 100. Opening or
refreshing the library does not dispatch queued builds. Fetch request detail
when the user opens a row, and fetch capability status only when needed.

Request detail:

```js
{
  id, request, criteria, workflowId, parentId, status, createdAt, updatedAt,
  draft: null || { revision, summary, workflow, checks, untestedCriteria, cases, validation, boundaries, publicationMode, baselineActive, cutover?, createdAt },
  diff: null || { added, removed, changed }, // arrays of { path, before?, after? }
  test: null || { revision, passed, executionId, testedAt, method, checks, cases, diagnostic, instanceId },
  publication: null || { revision, workflowId, draftRevision, nativeVersionId, publishedAt, strategy, previousWorkflowId, operationId, instanceId?, original? },
  rollback: null || { revision, workflowId, rolledBackAt, operationId, originalWorkflowId?, restoredVersionId? },
  monitor: null || { checkedAt, health, drifted, executions, originalState? },
  operation: null || { id, retryOf, state, phase, draftRevision, executionId, createdAt, startedAt, finishedAt, error },
  buildReceipts: [/* all build operations */],
  recovery?, // { action, operationId, workflowId, workflowName, nativeVersionId, revision, strategy, retryUntil, message, original?, phase?, canRestoreOriginal? }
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

On `GET /api/author/:id`, `publication.instanceId` is the observer instance ID
when an observer API key is configured, its base URL matches the publication
endpoint, and the current engine is attested against the recorded publication
binding. Otherwise it is `null`. Use it with the exact workflow/version or
execution ID for Hub links.

States: `requested`, `drafted`, `tested`, `test_failed`, `published`,
`rolled_back`, or `recovery_required` (a native write could not be verified).
`monitor.health` is `healthy`, `failing`, `drifted`, or `no_executions`.
For cutover, `monitor.originalState` is `inactive`, `active`, `changed`, or
`missing`. A cutover is drifted whenever the original is not inactive and
unchanged, even if the replacement still runs successfully.
Executions have `{ id, status, startedAt, stoppedAt }`. A repair collects
monitor evidence and makes a separate draft. It follows the same test and
revision-bound publication process.

Use `draft.revision` for test and publish; use `publication.revision` for
rollback. The confirmation body is required for both native publication and
rollback. A request targeting an existing workflow has `draft.publicationMode`
equal to `sibling`. For an active original, `draft.cutover` is present only when
its current and published versions matched when drafted. It exposes
`{ workflowId, name, versionId }` for the version-bound confirmation.
Choose **Review cutover** in the tested Studio request to pause the original
before activating its replacement, or explicitly approve dual-run if both can
remain active. Cutover rollback unpublishes the replacement before restoring the
original at the reviewed native version. Other rollback unpublishes the Hub
publication. A `409` means the submitted revision, request state, or n8n version
changed; refresh the request and review the current state. Draft, test, publish,
rollback, and reconcile requests wait for the operation result. Disable repeated
actions while a request is pending. Repair queues its own build.

### Build and test

Generate the request `id` and build `operationId` with `crypto.randomUUID()`.
Reuse those IDs if the save or queue response is lost. Reusing a request ID
with different request text, criteria, or target returns `409`; reusing a
build ID returns its existing receipt rather than launching another build.
Build and test never publishes or approves a workflow.

Queue entry points return as soon as the operation is persisted. Poll
`GET /api/author/:id` while `operation.state` is `queued`, `running`, or
`canceling`. The operation belongs to the Hub process, so closing a window or
losing a connection does not cancel it. `operation.phase` is `draft` or `test`;
`draftRevision` identifies the exact graph under test. Terminal states are
`succeeded`, `failed`, `canceled`, and `interrupted`. The request's usual
`draft`, `diff` and `test` fields remain the review surface. `error`, when
present, is `{ code, message }`; `codex_quota` calls for waiting until the
configured Codex login has capacity again. Capacity failures return `429`.

Cancel uses the existing operation ID and is safe to resend. An in-flight
Studio subprocess may finish its current step; a canceled step's result is
not committed. After a Hub restart, queued work resumes from its saved phase; a
previously running operation becomes `interrupted` and is not replayed.
To retry a failed, canceled, or interrupted operation, send a **new**
`operationId` and its original ID in `retryOf`. A retry can reuse the exact
committed draft when failure or interruption was during testing. The
separate Draft and Test actions remain available for diagnosis.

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
   the local Docker context, Compose project/service, pinned image digest,
   exclusive loopback port, and Compose-bound `automation-hub-engine-local_data` volume. The data
  binding survives a normal container replacement using the same volume.
  A fixture container instead needs an `automation-hub-author-*` name and
  the label `com.automation-hub.author.isolated=true`.
- `HUB_AUTHOR_N8N_API_KEY`: a key separate from the observation or MCP key,
  sourced from the dedicated production engine for production. Scopes:
  `workflow:create`, `workflow:read`,
  `workflow:activate`, `workflow:deactivate`, `execution:list`, `execution:read`.
- `codex` and `docker` must be available on the Hub host. The Codex CLI uses the
  host's local ChatGPT login. `HUB_AUTHOR_CODEX_BIN` can select a specific
  CLI executable. No npm dependencies are required.

Studio follows the official n8n [workflow lifecycle and node configuration
skills](https://github.com/n8n-io/skills), compiles a native graph with the
installed SDK, and tests it with the native execution CLI. The Hub uses
the n8n public API to create, publish, inspect and unpublish reviewed versions.

The Hub checks native revisions before mutation and on readback, and publishes
a specific native version. It creates a separate replacement rather than
overwriting the original. For cutover, it confirms that the replacement has
been staged inactive, unpublishes the reviewed original, confirms original
inactivity, then activates the replacement. Rollback reverses that order.
There can be a gap without triggers; existing executions can continue.
Avoid concurrent native edits, activation or deactivation during a cutover or
its recovery: the n8n unpublish endpoint does not accept a conditional
revision, so edits outside Studio can race its last native read. An ambiguous native write is recorded as
`recovery_required`. Before every mutation, Author records the operation ID,
reviewed revision, binding, and the native version when known. Independent
create, publish and unpublish requests derive distinct idempotency keys
from that operation ID. No native retry occurs automatically.

An approved reconcile can confirm a matching native readback without writing.
If the state is still unresolved, it can resend the same recorded POST when the
verified engine image and credential are unchanged and the operation is less
than 11 hours old. This is inside n8n's 12-hour retention window. If the
reviewed baseline changed or the replay window closed, the operation remains
held for inspection in n8n.

If cutover is pending, **Review reconciliation** continues the same operation.
After an uncertain replacement activation, Studio withholds restoration until
n8n acknowledges the exact recorded idempotency key. An inactive read alone
does not settle that request. If reconciliation confirms publication, use
**Roll back cutover**. **Review restoring original** is available earlier when
restoration can proceed safely: it settles any pending pause with the same
key before reversing direction. If a successful activation response was saved
but the final readback failed, restoration remains available subject to the
same definition and version checks.

Run `node checks/author-proof.mjs` to reproduce the lifecycle. It creates its
own disposable publication target and Studio test containers with private
state; preconfigured n8n targets are never used. The pinned local n8n image
must be available to Docker.
`node checks/author-proof.mjs --fixture-codex` uses a deterministic model
response from a private loopback fixture through the real Codex CLI, then
runs the same Studio and n8n lifecycle; it does not verify model quality.
Add `--browser` after building the production interface to exercise the Studio
route and confirmed publication UI.
The proof writes local evidence under `.data/author-fixture/`
and removes the disposable publication container.
