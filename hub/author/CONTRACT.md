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
| `POST /api/author` | `{ id?, request, criteria?: string[], workflowId?, build?: { operationId } }` | Save the request, optionally queue **Build and test** in the same action |
| `GET /api/author/codex-handoff` | — | Operator only. Returns enrollment availability and an opaque revision covering the current Codex client and grants. |
| `POST /api/author/codex-handoff` | `{ id, expectedEnrollment, request, criteria, workflowId?, instanceId?, nativeVersionId? }` | Operator only. Shares one request with the enrolled Codex author. Revisions require the observed engine and a current version grant. No build or publication is started. |
| `GET /api/author/:id` | — | Request detail |
| `GET /api/author/:id?view=brief` | — | Only `{request, criteria}` for **Reuse brief**. Does not launch a build or copy bindings, authority, or receipts. |
| `POST /api/author/:id/build` | `{ operationId, retryOf? }` or `{ operationId, bindRevision }` | Queue **Build and test**, retry a named operation, or bind the exact local draft and queue fresh isolated tests |
| `POST /api/author/:id/cancel` | `{ operationId }` | Cancel the exact queued/running build |
| `POST /api/author/:id/draft` | — | Request detail with newly generated draft |
| `POST /api/author/:id/test` | `{ revision }` | Request detail with native execution evidence |
| `POST /api/author/:id/stage` | `{ revision, approved: true }` | Creates the passing credential-dependent draft as a separate **inactive** n8n workflow. |
| `POST /api/author/:id/verify-bindings` | `{ revision, workflowId }` | Read-only verification of the credential selections saved on the exact staged workflow in n8n. |
| `POST /api/author/:id/publish` | `{ revision, approved: true, strategy?, bindingRevision?, workflowId?, nativeVersionId? }` | Publication evidence. Credential-bound publication requires all three binding fields. Use `"sibling"` for an inactive original, or explicitly select `"cutover"` or `"dual-run-sibling"` for an active original. |
| `POST /api/author/:id/rollback` | `{ revision, approved: true }` | Request detail with rollback evidence |
| `POST /api/author/:id/reconcile` | `{ operationId, revision, approved: true, restoreOriginal?: true }` | Rechecks and resumes the recorded operation. When `recovery.canRestoreOriginal` is true, explicit `restoreOriginal: true` abandons cutover and restores the reviewed original. |
| `POST /api/author/:id/monitor` | — | Request detail with a fresh published-workflow inspection |
| `POST /api/author/:id/repair` | `{ id, build: { operationId }, request?, criteria?: string[] }` | **New** request with its build queued, linked to its parent and any additional criteria appended |

`capabilities` is `{ configured, studioReady, localDraftReady, publicationReady, cutoverReady, credentialBindingReady, isolated: true, engineVersion?, publicationTarget, studioReason?, publicationReason?, reason? }`.
The pinned isolated runtime and publication target are checked independently.
`studioReady` means the catalog check passed; this does not check the Codex login.
`localDraftReady` means Studio is ready and publication setup is incomplete.
`configured` means both Studio and publication are ready. The Hub can manage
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

During a synchronous draft or test, request detail includes a transient `diagnostic` value of `draft` or `test`. Overlapping attempts return a conflict. A brief shared by an operator includes `provider: "codex"` and `assignedBy: "operator"`. The operator’s detail response also has `assignmentActive`, which checks the current enrollment and any required workflow grant. Revocation preserves the request while disabling the handoff.

Request detail:

Requests started from **Propose revision** on an observed workflow include `observedWorkflow: {instanceId, versionId}` alongside `workflowId`. The build compares the observer and publication endpoints and verifies the exact workflow/version before Studio projects its topology and allowed settings for Codex. The before-values used in the private workflow diff remain local. Changing that selection requires a new request, even if two engines use the same workflow ID. A manually entered workflow ID refers to the separately configured publication engine.

```js
{
  id, request, criteria, workflowId, parentId, status, createdAt, updatedAt,
  draft: null || { revision, summary, workflow, checks, untestedCriteria, cases, validation, boundaries, sourceReview?, publicationMode, publicationBound, baselineActive, cutover?, createdAt },
  diff: null || { added, removed, changed }, // arrays of { path, before?, after? }
  test: null || { revision, passed, executionId, testedAt, method, checks, cases, diagnostic, instanceId, invocationEvidenceVersion? },
  publication: null || { revision, workflowId, draftRevision, nativeVersionId, publishedAt, strategy, previousWorkflowId, operationId, instanceId?, original?, bindingRevision?, bindingApprovedAt? },
  rollback: null || { revision, workflowId, rolledBackAt, operationId, originalWorkflowId?, restoredVersionId? },
  monitor: null || { checkedAt, health, drifted, executions, originalState? },
  operation: null || { id, retryOf, state, phase, bindRevision?, draftRevision, executionId, createdAt, startedAt, finishedAt, error },
  buildReceipts: [/* all build operations */],
  credentialReadiness?, // { requirements, held, stage, reviews, editorUrl? }
  sourceEditorUrl?, // available for source review when the n8n engine binding is attested
  evidenceRetest?, // "http" or "invocation" for current, older passing evidence that cannot authorize publication
  recovery?, // { action, operationId, workflowId, workflowName, nativeVersionId, revision, strategy, retryUntil, message, original?, phase?, canRestoreOriginal?, canRetest? }
}
```

Absent identities are `null`. Draft and test checks identify a criterion by its
1-based `criterion` index. A draft check has `{ criterion, case, node, field,
expected, item, output, invocation? }`; a test check adds `actual` (when
present), `passed`, and a diagnostic for a missing or ambiguous invocation.
`field` is a path array, e.g. `["summary", "severity"]`. `invocation` is a
zero-based node invocation index from 0 to 49. Omitting it requires exactly
one recorded invocation. Older passing evidence for a check at or downstream
of converging edges must be retested before publication.
An operator can leave criteria empty when creating a request. The first successful Studio draft then supplies 1–12 criteria from the brief and validates the fixture assertions against their order. The Hub stores these criteria with the request. `codexCriteriaCount` identifies how many leading criteria Codex proposed. Rebuilds reuse the saved criteria. Repairs inherit them and append any operator additions. Provider-created requests still require explicit criteria.

`untestedCriteria` lists `{ criterion, text }` for criteria that need manual
review, such as schedule cadence. A passing native test compares the draft's
assertions with real node outputs; it does not certify the meaning of the
original prose. Review the assertions along with the diff.

When `recovery.canRetest` is true, `POST /api/author/:id/test` may rerun the
exact pending draft revision in isolation. This applies when a publication is
still in `create` or `pause-original` and its HTTP or invocation evidence
needs a new passing test. A retest leaves the recorded native operation
intact; reconcile separately with its original operation ID and revision.
Once activation has been attempted (`publish` phase), reconcile the recorded
native write instead.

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

### Credential readiness

1. Review the isolated test and draft. **Review inactive staging** authorizes
   creation of one inactive workflow. It does not pause or activate either workflow.
2. Use **Open … in n8n**. On the listed nodes, select credentials in the native
   credential picker, save, and leave the workflow inactive. Keep other parts of
   the workflow unchanged. Add or update credential values only in n8n's
   credential editor; do not paste credential values into node parameters,
   requests, or fixtures.
3. Return to Studio and choose **Verify saved bindings**. Studio compares the
   staged and current native definitions and requires the exact expected
   credential type on each listed node. It checks the references against the
   native credential metadata API. Verifying creates a review receipt and does
   not run the live workflow. The isolated tests use fixture responses; they
   do not validate credentials against the external service.
4. Review the native selections and explicitly approve the staged workflow ID,
   bound native version, and binding review revision. Studio rechecks them
   before publishing. A changed reference, definition, or credential metadata
   requires verification again; restore the reviewed definition or start a new
   Studio request if the change goes beyond binding. For a replacement, select
   the usual explicit sibling, dual-run, or cutover strategy.

Supported bindings are fixed Generic Header, Basic, and Query Auth references
on supported HTTP Request versions in the pinned engine. Simulated integrations
and other credential modes, including dynamic credentials and client TLS
credentials, remain held. Studio keeps imported HTTP URLs, headers, query and
body values out of model context. Recognized inline HTTP authentication and
revisions that lose an original credential dependency are still held from native
publication. Stage
and verification require the Author key to advertise
`credential:read` and the metadata read operation. Studio never reads credential
values or copies credential records into the Hub; binding receipts retain workflow
and version IDs, timestamps, and hashes. The native editor remains the place to
inspect credential selections. Workflow and credential changes outside Studio
should stop during approval, cutover, or recovery.

An ambiguous stage has its own reconcile receipt, which can only finish
staging inactive. The staged workflow stays in n8n, including after rollback.
Create a new Studio request for a different graph. Older pending publications
without credential approval cannot resume activation through Studio.

### Build and test

Generate the request `id` and build `operationId` with `crypto.randomUUID()`.
Reuse those IDs if the save or queue response is lost. Reusing a request ID
with different request text, criteria, or target returns `409`; reusing a
build ID returns its existing receipt rather than launching another build.
Build and test never publishes or approves a workflow.

When the publication URL, container, or separate Author key is missing, a new
request without a workflow target can draft and test locally. Revisions and
repairs still require their attested publication engine. A configured target that
fails attestation is reported as unavailable; it is not used for an isolated test.
A local draft is marked `publicationBound: false` and stays local across reruns.
After setting up the publication connection, **Bind and retest for publication**
sends the local draft's exact revision as `bindRevision`. This attests the
current target, preserves the graph, creates a new target-bound revision, clears
the local test from the review surface, and queues the test phase without calling
Codex again. It does not write to n8n. Review the new passing evidence and
explicitly approve that new revision before staging or publishing.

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
runtime. For target-bound drafts those runtimes must also be separate from the
attested publication container. See [the Studio contract](../studio/CONTRACT.md).
Monitor loads recent executions of the published workflow on demand.

## External author providers

[Provider enrollment and CLI](PROVIDERS.md) document scoped access for Grokbot, Codex and other clients. The operator uses the same Studio review, binding and publication routes for provider-authored drafts.

## Host configuration

- `HUB_AUTHOR_N8N_URL`: the new dedicated engine's `http://127.0.0.1:<port>` address.
- `HUB_AUTHOR_N8N_CONTAINER=automation-hub-engine-local-n8n-1`: the exact
  container from the [engine setup](../../engine/README.md). Author checks
   the local Docker context, Compose project/service, pinned image digest,
   exclusive loopback port, and Compose-bound `automation-hub-engine-local_data` volume or an explicitly selected, labeled [restored home volume](../../maintenance/README.md). The data
  binding survives a normal container replacement using the same volume.
  A fixture container instead needs an `automation-hub-author-*` name and
  the label `com.automation-hub.author.isolated=true`.
- `HUB_AUTHOR_N8N_API_KEY`: a key separate from the observation or MCP key,
  sourced from the dedicated production engine for production. Scopes:
   `workflow:create`, `workflow:read`,
   `workflow:activate`, `workflow:deactivate`, `execution:list`, `execution:read`.
   Add `credential:read` to enable credential binding verification.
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

To reproduce only the rendered first-use path from a checkout, start local
Docker with the [pinned n8n image](../../engine/compose.yaml) available, and
install the Codex CLI on `PATH`. No Codex sign-in or n8n setup is required.

```sh
npm ci
npm run browser:install
npm run build
node checks/author-proof.mjs --first-use
```

`--first-use` runs Chromium against the built Hub with fresh private data and
no publisher. It submits the synthetic heartbeat brief through Studio. The real
Codex CLI sees that brief and the installed SDK context, with no source workflow
or monitor evidence, and receives one deterministic proposal from the private
loopback fixture in `checks/author-responses.mjs`. The pinned n8n runtime runs
two isolated cases. The proof checks the rendered passing evidence and the API
refusal to publish the local draft. Its receipt is under `.data/author-fixture/`.
This mode does not exercise live model generation, production schedule delivery,
target binding, or publication.

Run `node --test checks/author-credentials.test.mjs` for binding conflicts and
recovery coverage. `node checks/author-credentials-live.mjs --browser` stages a
workflow on a fresh pinned n8n engine, saves a disposable credential reference
through n8n's editor backend, uses the built Studio UI to approve the exact
version, and verifies a native authenticated request to a disposable HTTP site
and rollback. Build the UI first with `npm run build`. The live proof uses no
existing n8n instance, provisioned credential, or personal Hub data.
