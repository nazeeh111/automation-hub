# Scoped worker API

The Hub authenticates the caller and passes `role: "ui"` (operator web session) or `role: "runtime"` (dedicated bearer credential). Use a separate credential for n8n. An unrecognized route outside `/api/workers` returns `undefined` from `workerRoute`; a worker route returns JSON or throws an error with `.status` and `.code`. Pass the `URLSearchParams` from the request as `query`. Internal `emit(event)` receives `{key,type:"workers.changed",runId,itemId?,status,revision,counts,provider,receiptRecorded}`. `counts` is the run's item counts at the transition; `provider` is the optional runtime-reported native origin; `receiptRecorded` only indicates a matching worker-ledger receipt for a completed item. Older outbox entries may lack these three fields. The outbox commits with the state change and resends unacknowledged events with the same key on a later request or `startWorkers({directory,emit})`. Reporter exposure requires [an exact scoped grant](../../docs/reporting.md#worker-run-and-item-grants).

## Routes and roles

All paths below are relative to `/api/workers`. `ui` and `runtime` can read the run/item ledger. Only `ui` can read the pending browser screen through the handoff route or record human input. Requests must contain only the documented fields.

| Method and path | Role | Request and response |
| --- | --- | --- |
| `GET /catalog` | either | `{mode,setup,workers:[{id,kind,description,setup,maxStartsPerMinute?}]}`; the start rate is returned for installed workers |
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
| `POST /runs/:runId/items/:itemId/transfer-resume` | local ui | `{revision}` → `{item}`; only an exact held resumable transfer |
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

Mutations require the `revision` observed immediately before the operation. A stale step returns the current record without executing; a future revision is a 409. A replay of recorded human input is idempotent if it matches the exact request and answer; a different answer, a superseded request, or a different run/item cannot resolve it. The answer is a nonblank string of at most 500 UTF-16 code units. A checkpoint may require an exact approval phrase shown in its prompt; an invalid phrase leaves the checkpoint pending. A saved checkpoint can include a browser screen or a document draft. An operator answer changes only that exact item and does not execute it. Snapshot browsers close before handoff. The local browser-session worker opens a separate visible window for sign-in; n8n still owns the next step.

Creation/import and reads do not execute a step. `step` executes only the exact queued item with the observed revision. A transport retry repeats the same request body, including the same revision. A request for a current `running` or otherwise nonqueued item is a no-op. When all eight slots are occupied, the Hub returns `429 WORKER_CAPACITY` before claiming the item. The generated n8n workflow waits for its polling interval, reads the exact item and uses its current status and revision to choose the next action. `retry` queues one `retryable` item without executing it. `reconcile` reads the exact durable receipt without replaying a write; a matching receipt completes the item, proven absence makes it retryable. Cancel marks queued/waiting/retryable work canceled, fences in-flight work, and sends in-flight writes to reconciliation. Restart reopens canceled work and preserves completed items and unresolved receipts. Only n8n schedules steps, batching, waits, or retries.

If a start would exceed an installed worker’s rate, `step` returns `429 WORKER_START_RATE`, `Retry-After` in whole seconds, and JSON `retryAt` (UTC) and `retryAfterSeconds`. The refused request leaves the item queued without a new revision, attempt, or model reservation. After waiting, re-read that exact item. Only issue a step if it is still queued, using its current revision. Another accepted claim may take the available slot first; use the latest 429 if that happens.

## Owner-installed workers

In production the catalog loads `workers-policy.json` from the private Hub data directory. Create it with mode `0600`. Only the owner can configure workers. Restart or reload the catalog to inspect status; changes are checked on each request. Once queued, an item is fenced to the installed worker version. Editing its definition or script requires a new run. `mode` is `production` and `setup` is `ready`, `missing_policy`, or `invalid_policy`. Per-worker `setup` can also be `chromium_setup_required`, `live_model_disabled`, `codex_setup_required`, or `codex_budget_setup_required`.

```json
{
  "version": 1,
  "hosts": ["api.example.com", "www.example.com"],
  "workers": [
    {"id":"local.transform","kind":"script","description":"Normalize incoming text","script":"/absolute/private/normalize.mjs"},
    {"id":"report.json","kind":"api","description":"Read public report JSON","url":"https://api.example.com/report.json","maxStartsPerMinute":12},
    {"id":"report.review","kind":"browser","description":"Review public report HTML","url":"https://www.example.com/report"},
    {"id":"summarize","kind":"codex","description":"Summarize approved text","model":"gpt-5.4-mini-2026-03-17","instruction":"Summarize the input in two sentences.","maxOutputTokens":180}
  ],
  "codex": {
    "executable": "/absolute/path/to/codex",
    "keyFile": "/absolute/private/openai-key",
    "dailyCalls": 4,
    "perItemMicroUsd": 405000,
    "dailyMicroUsd": 1000000,
    "pricing": {
      "gpt-5.4-mini-2026-03-17": {
        "inputMicroUsdPerMillion": 1000000,
        "outputMicroUsdPerMillion": 6000000,
        "validThroughUtc": "YYYY-MM-DD"
      }
    }
  }
}
```

Every installed worker defaults to **30 starts in any rolling 60 seconds**. Set `maxStartsPerMinute` on an individual worker to an integer from 1 to 30. The limit is per worker ID in the Hub ledger across runs, versions, and process restarts. It counts accepted starts, including attempts that fail or are later canceled. Rate-only changes apply to queued items and use the same recent start history. Isolated fixtures do not use this rate cap.

- `script` takes `{text}`. It runs one owner-installed `.mjs` snapshot with Node in a disposable, unprivileged Docker container. The snapshot is the only host mount; the container has no network or credentials, a read-only filesystem, limited temporary space, and execution/resource limits. It receives bounded JSON on stdin and returns one JSON value on stdout. Start local Docker and pre-cache `docker.n8n.io/n8nio/n8n:2.50.9` (digest pinned by the worker). Defaults are `/usr/bin/docker` and `/var/run/docker.sock` on Linux, and `/usr/local/bin/docker` and `~/.docker/run/docker.sock` on macOS. Set `HUB_WORKER_DOCKER_EXECUTABLE` or `HUB_WORKER_DOCKER_SOCKET` for other approved local paths. `script_sandbox_required` means the sandbox is unavailable; there is no host execution fallback.
- `api` takes `{}`. It performs one GET to the exact approved HTTPS URL and returns `{data}`. The host must be explicitly listed and resolve exclusively to public IPv4; DNS is pinned to the connection. There are no redirects, cookies, authentication, or runtime-provided headers. JSON limit: 64 KiB.
- `browser` takes `{}`. It fetches one HTML page under the same HTTPS scope, renders it offline with JavaScript and network access disabled, and saves its text as an exact run/item checkpoint. Only the corresponding UI request can record an answer. The next n8n step returns the saved snapshot and answer without revisiting the site. Requires installed Chromium.
- `browser-session` takes `{}` and is local-only. It uses a dedicated origin/account profile for visible local login and MFA, then resumes an approved file operation on the exact item. The UI uses `POST /runs/:runId/items/:itemId/takeover` and `POST /runs/:runId/items/:itemId/browser-resume`, each with `{revision,requestId}`. Uploads with uncertain results stay paused until verified by a matching site receipt. See [browser session policy and verification](browser-session/README.md).
- `resumable-transfer` takes `{}` and is local-only. One host approval binds the exact run/item, staged file, destination account/object and receipt. A runtime may step the queued item but cannot release an uncertain write. A held item presents `transferHold: true` on its exact read and step response. Its `reconcile` action is local UI-only and performs destination reads only; a matching final receipt completes it. The local UI-only `transfer-resume` rechecks those same bounds and queues a valid incomplete transfer without sending bytes. n8n owns the next step. See [install and exercise the worker](../transfers/README.md).
- `codex` takes `{text}`. Runtime model access uses a dedicated API key. Codex Studio continues to use its own household login. See the setup below.

### Enable and budget live Codex runtime workers

1. Install a trusted Codex executable and point `codex.keyFile` at an owner-only `0600` file containing a dedicated API project key. The child starts with a fresh home, read-only sandbox, shell tool disabled and a one-use loopback broker token. Neither Codex nor n8n receives the API key.
2. Check the [snapshot's limits](https://developers.openai.com/api/docs/models/gpt-5.4-mini) and the worst applicable [uncached input and output rates](https://developers.openai.com/api/docs/pricing) for that project. Enter the rates in **microdollars per million tokens** ($1 = 1,000,000 microdollars), rounded up; include any applicable markup. Set `validThroughUtc` to the last UTC day for which you approve those rates. The sample uses illustrative rates and a placeholder date. Only the reviewed `gpt-5.4-mini-2026-03-17` snapshot is supported. Mutable aliases, unknown snapshots, absent, expired or below-floor prices, and item caps too low to fit the reservation refuse setup.
3. Set `perItemMicroUsd` and `dailyMicroUsd` in **microdollars** and keep `dailyCalls` as a second ceiling. Then set `HUB_WORKER_ALLOW_LIVE_CODEX=1` on the intended runtime Hub and check `GET /api/workers/catalog` or **Connection settings → Worker setup** for `ready`. Recheck pricing before its expiry. Pricing and budget changes fence queued items to their prior configuration; create new runs for unstarted work after a change.

The broker sends one fixed, standard-tier, text-only Responses request with no tools, attachments or conversation state. Instruction and user text together are limited to 2,048 UTF-8 bytes (each up to 500 UTF-16 code units); the request caps generated tokens, including reasoning, at the configured `maxOutputTokens` (16–500). The step stops locally after 12 seconds. Each item reserves the full 400,000-token snapshot context window at the uncached input rate, plus the full configured output cap at the output rate, rounding the sum up to a microdollar. This covers provider framing without guessing an exact token count. The sample reserves **401,080 microdollars ($0.40108)** with `maxOutputTokens: 180`, so its $1 UTC cap permits two claims even though `dailyCalls` is four.

The claim and reservation commit together in the private `worker-runtime/ledger.sqlite`. The broker consumes that authorization once, on the same UTC day and while the claim is active, before opening the provider request. When the remaining daily amount or call limit cannot fit a claim, the worker returns `429 WORKER_MODEL_BUDGET` and leaves the item queued. Replays, cancellation, crashes, and ambiguous responses never refund or reissue a metered claim. Legacy unpriced calls block new claims for their UTC day.

These are limits on this Hub ledger's authorized model charges at the owner-approved rates. The reserved amount is a conservative estimate, not an invoice or a provider-side account cap; use the dedicated project's provider usage and billing to reconcile actual costs. Provider usage may be posted later, and other uses of the key, incorrect or changed rates, and taxes are outside the Hub's accounting. For a shared ceiling, use one authoritative metered runtime ledger and key; separate local and remote ledgers each have their own limits. Stop older worker processes before upgrading. If recovering from a ledger copy that may have lost reservations, keep live workers disabled for the rest of that UTC day and reconcile outstanding work before enabling them again.

## Explicit isolated fixtures

`HUB_WORKER_FIXTURES=1` selects only the synthetic catalog and a separate `worker-fixtures` ledger. Use it in an isolated Hub process and data directory. Production requests cannot use these IDs or fault injection.

All take `{text}` as a nonblank string of up to 500 UTF-16 code units. Worker IDs select code shipped with the application. Requests cannot specify commands, URLs, selectors, executable paths, browser profiles, or model configuration. The application and document journeys are local-only.

- `script.normalize`: optional `{review:true}` requests a replacement value; returns `{normalized}` from the bundled subprocess.
- `api.receipt`: optional `{fault:"before-write"|"after-write"}` simulates a lost first response; returns `{receiptId,text}` from a real HTTP request to a private synthetic loopback service.
- `browser.review`: retains the browser checkpoint and operator-entered value; returns `{confirmedText}` from an offline Chromium page. Requires the project browser installation.
- `codex.fixture`: runs the explicitly configured `HUB_WORKER_CODEX_EXECUTABLE` with a fresh home/workspace and a fixed private Responses fixture. Returns `{label:"fixture-reviewed",provider:"local-responses-fixture"}`; does not access a model account.
- `browser.application`: reads a synthetic form on a private, randomly bound loopback site and saves the exact statement as a checkpoint. Only `SUBMIT TO TEST SITE` on that active run/item/request/revision authorizes its submission. The next n8n step uses a fresh Chromium process with only that fixture URL enabled. The site accepts the form POST containing the approved statement and records `{receiptId,operationId,destination,submittedText}` durably before returning the receipt. Optional `{fault:"after-write"}` drops that reply; `reconcile` reads the matching receipt without resubmitting. No employer, caller-provided destination, account, or user profile is involved.
- `script.document`: uses the bundled script to prepare a synthetic intake summary. Only `APPROVE DOCUMENT` on its active checkpoint releases the retained draft. The next n8n step records `{filename,mediaType,content,sha256}`. `content` is the approved plain-text document; `sha256` is its UTF-8 digest.

## Run from n8n

For an always-on deployment, see [Optional remote workers](../remote/README.md). Use its authenticated HTTPS origin and its own runtime credential. A remote catalog includes each worker's `placement`. An installed `local-only` worker (the default unless explicitly approved for remote execution) reports `setup: local_only`; a queued hold returns `WORKER_LOCAL_ONLY` in the item error without changing the revision or claiming an attempt.

For [an operator-mediated local continuation](../remote/README.md#continue-one-held-item-after-the-mac-reconnects), `GET /local-identity` is UI-only on the local Hub. On the remote Hub's private operator endpoint, `POST /runs/:runId/items/:itemId/local-transfer` takes `{revision,localHubId}` and reserves one unstarted held item for a single local ledger. `GET` on that path reads `{transfer:{localHubId,runId,itemId,worker},item}`. `POST /runs/:runId/items/:itemId/local-result` takes `{revision,localHubId,localRunId,localRevision,localAttempt}` and returns `{item}` for the completed remote record. The local completion link is operator-relayed metadata; no result payload is copied and no remote attempt is claimed. The reservation survives restart and blocks remote execution even after a policy edit. A replay of the same reservation or result is idempotent. These operator actions are unavailable through runtime TLS ingress.

1. Use the exact Hub port from the private Hub endpoint. For Docker Desktop use `http://host.docker.internal:<port>`; for an n8n process on the host use `http://127.0.0.1:<port>`.
2. In that n8n instance, create a **Header Auth** credential named `Automation Hub Worker Runtime`. Set the header name to `Authorization` and its value to `Bearer <runtime token>`, using the Hub data directory's `runtime.token`.
3. Generate and import an inactive workflow. Bind the Header Auth credential on its HTTP Request nodes if n8n asks for it.

   ```sh
   node hub/workers/n8n-workflow.mjs http://host.docker.internal:4321 local.transform "Sample text" > workers.json
   ```

   Use the installed worker ID. API and browser workers take no text argument. To test only synthetic inputs in an isolated fixture process, use `--fixtures` instead of a worker ID. Edit **Build run** to provide a batch; maintain stable item IDs and use a new run ID for a different batch.

4. Manually execute the workflow. n8n batches steps, waits and reads exact items that are still running or awaiting input. For `WORKER_START_RATE`, it uses n8n’s Wait node and the refusal’s retry time, then reads that exact item before deciding whether to step it. Other HTTP failures report their status and Hub error code; transport retries reuse the exact request revision. The operator can review and answer the retained checkpoint from **Needs you**. Retryable items are requeued selectively; uncertain writes are reconciled before any retry. The generated workflow includes native correlation; when using an unconnected Hub, put `--unlinked` immediately after the Hub origin to omit it.
5. After an n8n execution stops or the Hub run is restarted, reattach to the same explicit items without issuing a new run:

   ```sh
   node hub/workers/n8n-workflow.mjs http://host.docker.internal:4321 --resume RUN_ID ITEM_ID [OTHER_ITEM_ID] > resume-workers.json
   ```

    Import into a fresh workflow to keep an existing workflow intact. The resume workflow retrieves the current item revisions and never replays completed work. The generated workflow bounds polling and rate-wait passes (75 by default), selective attempts, and the n8n execution timeout (at most one hour). If any limit is exhausted, resume the existing run and item IDs; the Hub retains the current state and receipts.

### Reproduce the isolated proof

Install project Chromium and point `HUB_WORKER_CODEX_EXECUTABLE` at a trusted local Codex executable. The proof uses fresh Hub storage and a uniquely named n8n container with separate runtime and operator credentials. It runs the fixture batch and proves three synthetic sandboxed scripts finish under a one-start-per-minute policy, with each rate refusal followed by a timed exact-item read and step. The default Docker image is `docker.n8n.io/n8nio/n8n:2.50.9` and must already be cached.

The worker tests require local Docker access for the orphan cleanup check. On Ubuntu CI, the standard Docker CLI and Unix socket plus the cached image are sufficient; the metered crash fixture does not require Codex or a model key.

```sh
HUB_WORKER_CODEX_EXECUTABLE="$(command -v codex)" node --test checks/workers.test.mjs
HUB_WORKER_CODEX_EXECUTABLE="$(command -v codex)" node checks/workers-n8n.mjs
```

For the isolated application and document proof, build the UI and run `node checks/workers-journeys.mjs`. n8n opens both checkpoints and persists a native wait. After a Hub restart, Chromium drives the published execution's exact item link and records approval. Separate n8n continuations reconcile the application receipt and finalize the approved document. This proof uses the same private Chromium and disposable n8n requirements, without a Codex provider or key.
