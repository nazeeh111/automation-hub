# Scoped worker API

The Hub authenticates the caller and passes `role: "ui"` (operator web session) or `role: "runtime"` (dedicated bearer credential). Use a separate credential for n8n. An unrecognized route outside `/api/workers` returns `undefined` from `workerRoute`; a worker route returns JSON or throws an error with `.status` and `.code`. Pass the `URLSearchParams` from the request as `query`. `emit(event)` receives `{key,type:"workers.changed",runId,itemId?,status,revision}`. The outbox commits with the state change and resends unacknowledged events with the same key on a later request or `startWorkers({directory,emit})`.

## Routes and roles

All paths below are relative to `/api/workers`. `ui` and `runtime` can read the run/item ledger. Only `ui` can read the pending browser screen through the handoff route or record human input. Requests must contain only the documented fields.

| Method and path | Role | Request and response |
| --- | --- | --- |
| `GET /catalog` | either | `{mode,setup,workers:[{id,kind,description,setup}]}` |
| `GET /runs` | either | Optional `?after=<cursor>&limit=50` → `{runs,nextCursor}` |
| `GET /needs-you` | either | `?after=<cursor>&limit=50` → `{items,nextCursor}` with `waiting_input` and `needs_reconciliation` items from all runs |
| `POST /runs` | runtime | `{runId,items:[{id,worker,input}],provider?:{workflowId,executionId}}` → `{run}` |
| `POST /runs/:runId/resume` | runtime | `{provider:{workflowId,executionId}}` → `{run}`; records the n8n continuation without changing run or item state |
| `GET /scoped` | either | `?instanceId=…&workflowId=…&executionId=…&after=…&limit=50` → `{scope,runs,counts,attention,attentionMore,nextCursor,nativeExecution}`; requires at least one native ID. Optional `verify=1` requires the UI role and `executionId`. |
| `GET /runs/:runId` | either | Optional `?after=<cursor>&limit=50` → `{run,items,nextCursor}` |
| `GET /runs/:runId/items/:itemId` | either | `{item}` |
| `GET /runs/:runId/items/:itemId/handoff` | ui | `{runId,itemId,revision,request}` for the current `waiting_input` checkpoint, else 409 |
| `POST /runs/:runId/items/:itemId/step` | runtime | `{revision}` → `{item}` |
| `POST /runs/:runId/items/:itemId/input` | ui | `{revision,requestId,answer}` → `{item}` |
| `POST /runs/:runId/items/:itemId/retry` | either | `{revision}` → `{item}` |
| `POST /runs/:runId/items/:itemId/reconcile` | either | `{revision}` → `{item}` |
| `POST /runs/:runId/cancel` | ui | `{revision}` → `{run}` |
| `POST /runs/:runId/restart` | ui | `{revision}` → `{run}` |

`runId` and item `id` are caller-defined, 1–80 ASCII letters/digits/underscores/hyphens, starting with a letter or digit. A run holds 1–1,000 unique items. The same run ID and semantically identical payload returns the existing run; changing its contents or item order returns 409. Lists are ordered by ID; `/needs-you` is ordered by `(runId,itemId)` across all runs. Pass `nextCursor` as `after` until it is `null`; `limit` is 1–100. List and exact-item reads also recover interrupted claims.

```ts
type Run = {
  id: string;
  status: "active" | "canceled" | "finished";
  revision: number; // changes with cancel/restart; item changes have independent revisions
  counts: Partial<Record<ItemStatus, number>>;
  createdAt: string;
  updatedAt: string;
  provider: null | {
    instanceId: string;
    workflowId: string;
    executionId: string;
    evidence: "runtime_reported";
  };
};
type ItemStatus =
  | "queued" | "running" | "waiting_input" | "completed"
  | "retryable" | "failed" | "needs_reconciliation" | "canceled";
type Request = {
  id: string;
  operationId: string; // stable `runId/itemId`; does not change on retry or resume
  kind: "input" | "browser";
  prompt: string;
  screen?: { title: string; text: string; source?: string }; // exact handoff response only; render as plain text
};
type Item = {
  runId: string;
  id: string;
  worker: string;
  status: ItemStatus;
  revision: number;
  attempt: number; // incremented only when an execution is claimed
  request: Request | null;
  result: unknown; // null until a result is recorded
  error: { code: string; message: string } | null;
  updatedAt: string;
};
```

### n8n linkage and the selected automation

- In a linked workflow, send `provider.workflowId = String($workflow.id)` and `provider.executionId = String($execution.id)` on creation. The Hub binds them to its configured n8n identity (the same `instanceId` as `GET /api/n8n`; set `HUB_N8N_INSTANCE_ID` for stability across URLs). A request cannot supply an instance ID or URL for a write. The originating tuple is immutable: replaying the same create is idempotent, a different origin on the same run conflicts, and existing unlinked runs remain unlinked.
- A subsequent native execution calls `/runs/:runId/resume` before stepping. This records its own native IDs in the same configured n8n instance, alongside the immutable origin. An imported resume workflow can have a different workflow ID; it is additional participation, never a replacement origin. Replaying that registration is a no-op. Legacy unlinked runs still resume and return `provider:null`.
- `GET /scoped` matches exact native IDs across creation and continuation records. A run appears once, even if the chosen workflow has several continuations. Pass the `instanceId` from the selected native view; it is a consistency precondition, not a server selector. The response `scope` is `{instanceId,workflowId,executionId}` with unset native IDs as `null`. Each `runs` row contains the normal `Run`, `runPath`, and `participation: ["origin" | "resume"]` relative to the scope. Counts summarize the entire matching set; paged runs use the usual `nextCursor`. These are **current shared batch counts**, not a claim about which attempt happened in a selected version.
- `attention` is a bounded preview of the first 20 exact `waiting_input` and `needs_reconciliation` items in the scope, ordered by run ID and item ID. Each contains `{runId,itemId,operationId,status,request,itemPath}`; `attentionMore` indicates additional items. Use `runPath` and `itemPath` for API reads, or the IDs with `workerLink(runId,itemId)` for the exact Hub screen.
- Worker linkage is always **runtime-reported correlation**. `verify=1` separately reads one native execution on the configured n8n instance and returns `nativeExecution: {state,workflowId,executionId,versionId}`. States are `verified`, `mismatch`, `not_found`, or `unavailable`, with IDs/version `null` where no independent response was obtained. Without verification it is `null`. A verified tuple confirms the native execution and its version if supplied by n8n; it does not independently prove the worker reported or executed a particular step. Never substitute the workflow’s current version or infer a match from names.

Mutations require the `revision` observed immediately before the operation. A stale revision returns the current record without executing; a future revision is a 409. A replay of recorded human input is idempotent if it matches the exact request and answer; a different answer, a superseded request, or a different run/item cannot resolve it. The answer is a nonblank string of at most 500 UTF-16 code units. The handoff data is a saved checkpoint of the fixed browser screen. The browser process closes before the handoff; n8n runs one new isolated bounded browser step after the operator enters input.

Creation/import and reads do not execute a step. `step` executes only the exact queued item with the observed revision. A transport retry repeats the same request body, including the same revision. A request for a current `running` or otherwise nonqueued item is a no-op; capacity exhaustion returns 429. `retry` queues one `retryable` item without executing it. `reconcile` reads the exact durable receipt without replaying a write; a matching receipt completes the item, proven absence makes it retryable. Cancel marks queued/waiting/retryable work canceled, fences in-flight work, and sends in-flight writes to reconciliation. Restart reopens canceled work and preserves completed items and unresolved receipts. Only n8n schedules steps, batching, waits, or retries.

## Owner-installed workers

In production the catalog loads `workers-policy.json` from the private Hub data directory. Create it with mode `0600`. Only the owner can configure workers. Restart or reload the catalog to inspect status; changes are checked on each request. Once queued, an item is fenced to the installed worker version. Editing its definition or script requires a new run. `mode` is `production` and `setup` is `ready`, `missing_policy`, or `invalid_policy`. Per-worker `setup` can also be `chromium_setup_required`, `live_model_disabled`, or `codex_setup_required`.

```json
{
  "version": 1,
  "hosts": ["api.example.com", "www.example.com"],
  "workers": [
    {"id":"local.transform","kind":"script","description":"Normalize incoming text","script":"/absolute/private/normalize.mjs"},
    {"id":"report.json","kind":"api","description":"Read public report JSON","url":"https://api.example.com/report.json"},
    {"id":"report.review","kind":"browser","description":"Review public report HTML","url":"https://www.example.com/report"},
    {"id":"summarize","kind":"codex","description":"Summarize approved text","model":"gpt-4.1-mini","instruction":"Summarize the input in two sentences.","maxOutputTokens":180}
  ],
  "codex": {"executable":"/absolute/path/to/codex","keyFile":"/absolute/private/openai-key","dailyCalls":4}
}
```

- `script` takes `{text}`. It runs one owner-installed `.mjs` snapshot with Node in a disposable, unprivileged Docker container. The snapshot is the only host mount; the container has no network or credentials, a read-only filesystem, limited temporary space, and execution/resource limits. It receives bounded JSON on stdin and returns one JSON value on stdout. Start local Docker and pre-cache `docker.n8n.io/n8nio/n8n:2.49.8` (digest pinned by the worker). Defaults are `/usr/bin/docker` and `/var/run/docker.sock` on Linux, and `/usr/local/bin/docker` and `~/.docker/run/docker.sock` on macOS. Set `HUB_WORKER_DOCKER_EXECUTABLE` or `HUB_WORKER_DOCKER_SOCKET` for other approved local paths. `script_sandbox_required` means the sandbox is unavailable; there is no host execution fallback.
- `api` takes `{}`. It performs one GET to the exact approved HTTPS URL and returns `{data}`. The host must be explicitly listed and resolve exclusively to public IPv4; DNS is pinned to the connection. There are no redirects, cookies, authentication, or runtime-provided headers. JSON limit: 64 KiB.
- `browser` takes `{}`. It fetches one HTML page under the same HTTPS scope, renders it offline with JavaScript and network access disabled, and saves its text as an exact run/item checkpoint. Only the corresponding UI request can record an answer. The next n8n step returns the saved snapshot and answer without revisiting the site. Requires installed Chromium.
- `codex` takes `{text}`. It is disabled until the owner explicitly sets `HUB_WORKER_ALLOW_LIVE_CODEX=1`, configures a trusted Codex executable, and provides a `0600` file with a dedicated model API key. The child uses a fresh home, read-only sandbox, no shell tool, and only a one-use private loopback broker token. The broker submits a single text-only request to the fixed Responses endpoint; the operator key is never passed to Codex or n8n. Text and output token caps, a 12-second step cap and a persisted UTC day call budget limit consumption. Once a metered attempt is claimed, cancellation or an ambiguous failure will not automatically issue a second billable request. The example model is an owner choice; fixture proofs do not contact its provider.

## Explicit isolated fixtures

`HUB_WORKER_FIXTURES=1` selects only the synthetic catalog and a separate `worker-fixtures` ledger. Use it in an isolated Hub process and data directory. Production requests cannot use these IDs or fault injection.

All take `{text}` as a nonblank string of up to 500 UTF-16 code units. Worker IDs select code shipped with the application. Requests cannot specify commands, URLs, selectors, executable paths, browser profiles, or model configuration.

- `script.normalize`: optional `{review:true}` requests a replacement value; returns `{normalized}` from the bundled subprocess.
- `api.receipt`: optional `{fault:"before-write"|"after-write"}` simulates a lost first response; returns `{receiptId,text}` from a real HTTP request to a private synthetic loopback service.
- `browser.review`: retains the browser checkpoint and operator-entered value; returns `{confirmedText}` from an offline Chromium page. Requires the project browser installation.
- `codex.fixture`: runs the explicitly configured `HUB_WORKER_CODEX_EXECUTABLE` with a fresh home/workspace and a fixed private Responses fixture. Returns `{label:"fixture-reviewed",provider:"local-responses-fixture"}`; does not access a model account.

## Run from n8n

1. Use the exact Hub port from the private Hub endpoint. For Docker Desktop use `http://host.docker.internal:<port>`; for an n8n process on the host use `http://127.0.0.1:<port>`.
2. In that n8n instance, create a **Header Auth** credential named `Automation Hub Worker Runtime`. Set the header name to `Authorization` and its value to `Bearer <runtime token>`, using the Hub data directory's `runtime.token`.
3. Generate and import an inactive workflow. Bind the Header Auth credential on its HTTP Request nodes if n8n asks for it.

   ```sh
   node hub/workers/n8n-workflow.mjs http://host.docker.internal:4321 local.transform "Sample text" > workers.json
   ```

   Use the installed worker ID. API and browser workers take no text argument. To test only synthetic inputs in an isolated fixture process, use `--fixtures` instead of a worker ID. Edit **Build run** to provide a batch; maintain stable item IDs and use a new run ID for a different batch.

4. Manually execute the workflow. n8n batches steps, waits and reads exact items that are still running or awaiting input. The operator can review and answer the retained checkpoint from **Needs you**, or open the exact item there. The next n8n pass sees its new revision and resumes it. Retryable responses are requeued selectively; uncertain writes are reconciled before any retry. Transport retries reuse the exact request revision. The generated workflow includes native correlation; when using an unconnected Hub, put `--unlinked` immediately after the Hub origin to omit it.
5. After an n8n execution stops or the Hub run is restarted, reattach to the same explicit items without issuing a new run:

   ```sh
   node hub/workers/n8n-workflow.mjs http://host.docker.internal:4321 --resume RUN_ID ITEM_ID [OTHER_ITEM_ID] > resume-workers.json
   ```

   Import into a fresh workflow to keep an existing workflow intact. The resume workflow retrieves the current item revisions and never replays completed work. The example caps each wait loop and selective retry; exhausting that budget leaves the current item state in the Hub.

### Reproduce the isolated proof

Install project Chromium and point `HUB_WORKER_CODEX_EXECUTABLE` at a trusted local Codex executable. The proof starts a dedicated Hub with disposable storage and imports only the synthetic workflow into a short-lived, uniquely named n8n container. It uses separate credentials for runtime steps and operator input. The default Docker image is `docker.n8n.io/n8nio/n8n:2.49.8` and must already be cached.

The worker tests require local Docker access for the orphan cleanup check. On Ubuntu CI, the standard Docker CLI and Unix socket plus the cached image are sufficient; the metered crash fixture does not require Codex or a model key.

```sh
HUB_WORKER_CODEX_EXECUTABLE="$(command -v codex)" node --test checks/workers.test.mjs
HUB_WORKER_CODEX_EXECUTABLE="$(command -v codex)" node checks/workers-n8n.mjs
```
