# Reporting from the local service

Run `node hub/report.mjs summary` for counts, `node hub/report.mjs outbound` for the receiver projection, or `node hub/report.mjs events` from this checkout while the Hub service is running. Closing the macOS window does not end the feed. The client reads the private endpoint file, verifies a fresh challenge, and uses **only the reporter credential**. Set `HUB_DATA_DIR` for a non-default installation.

For a separate local client, provision the contents of `reporter.token` using a private secret source. Send it in `Authorization: Bearer …` to these endpoints. It cannot access workflow bodies, run items, or mutation endpoints.

| Endpoint | Contract |
| --- | --- |
| `GET /api/summary` | Feed ID, latest cursor, counts of **recorded transitions** grouped by source/status, and latest known attention states for identifiable subjects. Counts are not totals of distinct successful effects. |
| `GET /api/events?after=0&limit=100` | Ascending cursor, time observed, source, kind, status, opaque subject (when available), unique event reference. Returns `feed`, `events`, `nextCursor`, `nextAnchor`, `more`. Limit: 1–500. |
| `GET /api/events?view=grokbot` | Same cursor and references, with `view: "grokbot-v1"`, an `evidence` label, and optional approved `context` on n8n workflows/executions and worker runs/items. |

Persist `(feed, nextCursor, nextAnchor)` **after** committing downstream effects. Pass `feed`, `after`, and the non-null `anchor` on subsequent reads; keep reading while `more` is true. Use `(feed, reference)` as the downstream deduplication key. When there are no newer events the cursor stays in place. Replaying from zero returns retained events, including after restart. An unknown feed, a cursor ahead of the database, or an anchor that identifies a different event at the same cursor returns HTTP 409. Inspect the selected workspace or restored backup before resetting the downstream checkpoint.

The default projection omits names, free-text messages, URLs, credentials, prompts and result payloads. An execution status describes what n8n recorded. It does not prove a destination received a message or made a change. Attribution and item evidence stay in the operator's authenticated Automations view.

## Grokbot view

Preview the exact feed without delivering anything:

```sh
HUB_DATA_DIR=/absolute/path/to/hub-state node hub/report.mjs grokbot
```

The view is redacted by default. For selected workflows on the configured n8n instance, set `HUB_GROKBOT_WORKFLOWS` to a JSON map of native workflow IDs to explicitly approved aliases, or `null` to include links without a name:

```sh
HUB_GROKBOT_WORKFLOWS='{"workflow_123":"Daily reports","workflow_456":null}'
```

Set it in the Hub service environment (in the private `service.env` for the installed Mac app) and restart the service. Aliases allow up to 64 ASCII letters, digits, single spaces and hyphens, starting and ending with a letter or digit. Use names intended for the destination audience; the Hub never substitutes a native workflow name. A malformed grant returns HTTP 503 for this view; the ordinary feed remains available.

`context` is `{name, hubUrl, n8nUrl}`. `hubUrl` is relative to the verified Hub origin and selects the exact instance and workflow, plus the execution when applicable. Open it in an authenticated Hub UI session. `n8nUrl` is the exact native editor route including the configured URL base path; it requires n8n access. A loopback editor link works from the host running that editor. Links identify what was observed and may later be stale. No link is guessed when an event lacks the required identity.

### Worker run and item grants

Set `HUB_GROKBOT_WORKER_RUNS` privately in the same Hub service environment. List an exact worker run ID with a safe alias and, optionally, exact item IDs and aliases within that run:

```sh
HUB_GROKBOT_WORKER_RUNS='{"batch_123":{"name":"Intake batch","items":{"item_42":"Receipt review"}}}'
```

- A run grant allows its named run link and aggregate counts. Each item requires its own grant under that run. An item with the same ID in a different run remains anonymous; unlisted item IDs and item details are never exposed. Link URLs for granted records contain their exact IDs. Open `hubUrl` in an authenticated Hub UI session; `runUrl` opens the parent worker run.
- Worker context includes `name`, `runName`, `hubUrl`, `runUrl` and, when available, `progress`: `total` and counts for `queued`, `running`, `waiting_input`, `needs_reconciliation`, `completed`, `failed`, `retryable`, and `canceled`. All are bounded counts from the same worker outbox transition, not current values at replay time. Counts summarize the granted run, including anonymous items. `status` records the transition or outcome; the exact item may also have a `blocker` of `operator_input_required`, `receipt_reconciliation_required`, or `retry_available`.
- If the worker run's originating n8n workflow has its own active workflow grant, worker context may include `origin` with that workflow's `workflowUrl`, exact execution `hubUrl` and `n8nUrl`, and `relation: "runtime_reported_origin"`. This proves neither independent correlation nor that the selected worker attempt happened in that execution.

Each Grokbot event has `evidence: {observed, effect}`. `observed` is `n8n_reported` for native workflow/execution observations, `worker_ledger` for worker transitions, or `hub_ledger` for other Hub records. `effect` is `not_verified`, `uncertain` when the observation is explicitly uncertain or requires reconciliation, or `worker_receipt_recorded` for a granted completed item with a matching receipt in the worker ledger. A ledger receipt does not independently verify an external effect; a `success` or `completed` status alone never claims one.

Context is captured when a new event is recorded. Enabling a grant does not backfill old events; removing or changing a grant redacts its retained context on replay after the Hub restarts. The cursor, reference and delivery key stay the same. Grokbot subject tokens are keyed to this feed and differ from the ordinary reporting subjects, so a receiver cannot verify guesses at private IDs from a subject token. Revocation cannot retract a previously delivered record and does not erase private backups. Ordinary reporting never includes enriched context or evidence labels. The Grokbot view excludes node data, prompts, answers, arbitrary error messages, credentials and result payloads.

## Outbound consumer

In **Connection settings → Reporting bridge**, open **Preview reporting data** to see the same read-only summary used by the local command, or select **Outbound events** to inspect the redacted projection delivered to a receiver. **Read reports locally** shows the summary command for this Hub.

To run the bridge through the Hub, open **Configure outbound delivery**. Save the exact receiver URL and a token issued by that receiver. Saving leaves delivery disabled. Stop any separately installed reporting process, check the approval beside the saved URL, then choose **Enable delivery**. New URLs and replacement tokens start at the current feed position. Disabling and re-enabling an unchanged receiver preserves its checkpoint and receipt keys. The Hub keeps the token in its private state and never returns it to the settings screen. The Hub must be running to deliver updates. **Disable delivery** stops further sends and preserves the checkpoint. Reconcile the saved receiver before resuming a held delivery.

For deployments that manage a separate process on the Hub host, use the following private configuration instead:

| Setting | Meaning |
| --- | --- |
| `HUB_DATA_DIR` | Absolute path to the selected Hub's private state, used to discover and verify its current endpoint and read `reporter.token`. |
| `GROKBOT_STATE_DIR` | Separate absolute path to the bridge's own private state. Keep it across restarts. |
| `GROKBOT_OUTBOUND_URL` | Exact operator-approved receiver URL. Use HTTPS, or HTTP on `127.0.0.1` for a local receiver. Redirects are rejected. |
| `GROKBOT_OUTBOUND_TOKEN` | Separate bearer secret for that receiver. |

Run `node hub/reporting/grokbot.mjs once` to replay to the current tail, or `node hub/reporting/grokbot.mjs watch` to poll every five seconds when caught up. Either command accepts an absolute path to an owner-only `0600` environment file as its last argument. When supplied, the file is the bridge's configuration source. A new CLI state directory starts from the beginning of the retained feed. Review that backlog before switching recipients. The bridge forwards all projected records, including anonymous ones. Configure the receiving side to decide which records are worth surfacing and to render aliases as text and links as links.

Use one delivery process per Hub. The supported CLI and the Hub-managed bridge share an exclusive lease, and the CLI refuses to deliver while the Hub configuration is enabled. To migrate from an older bridge, unload it before enabling Hub-managed delivery.

The receiver contract is a JSON `POST` with `{schema: "grokbot-v1", key, feed, event}`. The `Idempotency-Key` header and body `key` are both `<feed>:<event.reference>`. The receiver must durably deduplicate that key **before** acknowledging with a 2xx JSON body `{key, status: "accepted"}`. A repeated committed key returns `{key, status: "duplicate"}` without producing another effect, even if the feed has since redacted its context. Acknowledgment means receipt at this boundary; it is not evidence of message delivery to a person.

The bridge saves `(feed, cursor, anchor)` after the whole page is acknowledged. If a receipt is lost, the same events and keys may be posted again; the receiver must return its existing receipt without reapplying the effect. `watch` reconnects through the endpoint file after downtime and retries transport interruptions, HTTP 429, and server errors. A feed conflict, receiver change, authentication failure, redirect or invalid receipt stops the bridge. Reconcile the source and receiver records before clearing or replacing its checkpoint. The receiver URL is pinned in the checkpoint; the bearer token can rotate independently.

### Keep the bridge running on macOS

The separate [LaunchAgent template](../hub/reporting/local.automationhub.grokbot.plist) runs the bridge across window closures and starts it at login. Set its four absolute paths (Node, checkout script, private `grokbot.env`, and error log) before installing. Put the environment file and log in an owner-only directory. The LaunchAgent starts only when explicitly installed; enabling it authorizes replay to the configured receiver. It retains the bridge checkpoint and restarts after process crashes. A normal exit with a fatal feed or receiver error stops delivery and leaves the checkpoint for reconciliation.

After reviewing the exact destination and retained backlog, validate and load the edited copy:

```sh
agent="$HOME/Library/LaunchAgents/local.automationhub.grokbot.plist"
plutil -lint "$agent"
launchctl bootstrap "gui/$(id -u)" "$agent"
```

Use `launchctl bootout "gui/$(id -u)/local.automationhub.grokbot"` to unload it before changing its configuration. After reconciling a fatal error in an already loaded job, use `launchctl kickstart "gui/$(id -u)/local.automationhub.grokbot"` to resume. Preserve `GROKBOT_STATE_DIR` throughout.

The bridge requires a receiver or adapter implementing the receipt contract. The loopback proof (`node --test checks/grokbot.test.mjs`) covers the real observer, worker ledgers, scoped exact item routes, pagination, committed-but-lost receipts, and replay across a Hub restart. It does not verify a deployed Grokbot receiver or personal accounts.

After building the UI, `node checks/connect-ui.mjs` verifies the settings flow with a disposable loopback receiver. It checks the redacted previews, exact receiver approval, restart after a lost acknowledgement, disable, and a receiver change that starts at the current feed position.
