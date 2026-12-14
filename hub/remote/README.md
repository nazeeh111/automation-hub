# Optional remote workers

Run n8n and the Hub worker host on an always-on Linux machine (or on separate always-on machines on a private network). n8n owns the schedule and native executions; the remote Hub owns its worker runs, exact item revisions and receipts. Once n8n has the remote worker URL and a published schedule, a Mac can disconnect or turn off. The default local Hub remains independently usable.

The remote entry point adds a TLS listener for `/api/workers/*`, using the same [worker contract](../workers/CONTRACT.md) and a dedicated worker runtime bearer. The operator Hub stays on server loopback. Use SSH forwarding for the operator UI, including handoffs, cancel and restart. The TLS listener only accepts the runtime role; it does not serve the UI, Studio, connection settings, reporting, n8n credentials or the local endpoint. A runtime token can read the remote worker ledger and step installed workers, so restrict the listener to the private network and the designated n8n/monitoring hosts.

## Install on an owner-controlled host

1. Set up persistent n8n on an always-on host. The [engine guide](../../engine/README.md) has a dedicated self-hosted instance; run it on that host rather than on the Mac. Keep its editor and backups private. Use a dedicated Hub service account, Node 24.14+, and a checkout on the worker host; run `npm ci` and `npm run build` there. Install only the worker prerequisites you use, per the [worker contract](../workers/CONTRACT.md). For Docker-sandboxed scripts, configure an approved local Unix socket and pre-cache the pinned image. Access to a rootful Docker socket is privileged; only grant it on a host you control.
2. Make a new, persistent `0700` Hub data directory owned by the service user. Copy [`service.env.example`](service.env.example) into a private `0600` file; set the data directory, private bind address, exact TLS DNS name and port, and absolute TLS file paths. Give the service user a private `0600` key and a PEM leaf/intermediate chain. The DNS name must match the certificate, and n8n must trust its issuing CA; configure that trust in the n8n host/container and leave certificate checks on. No plain HTTP worker ingress is started. If n8n is in a container, use a host address/DNS name reachable from the container; that container's loopback is its own.
3. Install the owner-private `workers-policy.json`. Mark each remote-approved definition `"placement": "remote"`; all other installed definitions (including those with no placement field) are held on this deployment. Configure n8n's observer URL, separate read-only key and stable instance ID if you need native linkage. A linked workflow needs this identity; use `--unlinked` for an intentional worker-only deployment.
4. As the service user, start `node --env-file=/etc/automation-hub-remote/service.env hub/remote/service.mjs`. On systemd systems the supplied [`automation-hub-remote.service`](automation-hub-remote.service) gives an example startup/restart unit. Match the service account, file ownership, Node path and checkout location to the host before enabling it. Keep the same Hub directory and n8n data volume on restart. If rotating a TLS certificate or `runtime.token`, restart this worker host and update its n8n credential and any private monitor. Reconcile an uncertain step against the exact retained item before retrying.
5. In the designated remote n8n instance, use **Header Auth** with header `Authorization` and value `Bearer <remote runtime.token>` from the remote data directory. Do not reuse the Mac's token. Generate the inactive example against the remote HTTPS origin:

   ```sh
   node hub/workers/n8n-workflow.mjs https://workers.example.internal:8443 owner.normalize "An approved input" > workers.json
   ```

   Review the workers and input, import it, and bind that dedicated credential on the HTTP Request nodes. To run while the Mac is off, replace the example's manual trigger with the intended native schedule and publish only after the operator approves the exact workflow version and trigger. Verify the execution in that n8n instance and inspect its exact remote run/items. Generating or importing the example alone does not schedule it.

## Studio and author providers on the remote host

Set `HUB_REMOTE_AUTHORING=1` in the private remote service environment and restart the service. Open **Studio** through the operator SSH tunnel. Drafts, test evidence and grants live in the remote Hub data directory. Authoring is disabled by default. When enabled, the worker TLS listener still serves only worker routes and accepts only the runtime credential.

- Install the exact pinned n8n image and make a local Unix Docker socket available to the Hub service user for fixture validation and tests. For **Build and test** from a written brief, install a supported Codex CLI on that host, configure its login under the Hub service account, and set `HUB_AUTHOR_CODEX_BIN` to its absolute path if needed. This uses the service account’s own home and login. Provider-submitted native drafts use the existing CLI protocol and do not require the Hub to run Codex.
- For publication, run the managed n8n engine on the same host at its verified loopback origin. Supply a separate Studio API key via `HUB_AUTHOR_N8N_API_KEY`, and set `HUB_AUTHOR_N8N_URL` and `HUB_AUTHOR_N8N_CONTAINER` in the private service environment. Keep it separate from the observer and runtime credentials. Use Studio to review the draft, fixture evidence and native change before approving publication. A worker-only deployment can keep its n8n on a separate host; that layout supports local drafting and testing on the Hub host without a publication binding.
- Enroll clients as the Hub service user on the remote host with `HUB_DATA_DIR` set explicitly. Store `author-providers.json` in that private data directory and each provider’s mode `0600` token in a separate mode `0700` location controlled by its operator. The [provider guide](../author/PROVIDERS.md) covers enrollment and exact workflow grants. Give the client only its own provider token. On Linux, set `HUB_AUTHOR_TOKEN_FILE` and `HUB_AUTHOR_ORIGIN` explicitly instead of using the Mac path defaults.

For a client running on the Hub host, use the remote operator loopback origin directly. For a client connecting from another machine, forward the **same port on both sides** so that the HTTP host and provider identity proof bind to the same origin. Example with the configured remote operator port of `4322`:

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4322:127.0.0.1:4322 <remote-host>
```

In a separate shell, with only that remote provider’s private token file:

```sh
HUB_AUTHOR_ORIGIN=http://127.0.0.1:4322 \
HUB_AUTHOR_TOKEN_FILE=/absolute/private/remote-provider.token \
node hub/author-client.mjs PROVIDER list
```

Keep the editor private. Forward its loopback port separately if an operator needs native n8n review. An authorized schedule on the remote n8n and eligible remote workers can continue after the operator tunnel closes and the Mac disconnects. A provider process running on the Mac needs its tunnel while it is making author requests; run an unattended provider on an always-on host. Mac-only steps still require the local machine.

Verify the opt-in with `node checks/remote-authoring.mjs`. It uses throwaway TLS, a private provider token and the pinned n8n fixture runtime. It checks the default refusal, provider draft, native fixture test, operator review and worker-only TLS boundary without publishing a workflow.

## Mac-only tasks and operator input

On the remote Hub, an installed Mac-only worker lists `setup: local_only`. A mixed batch retains a Mac-only item as `queued` with `error.code: WORKER_LOCAL_ONLY`; repeated steps return the exact record with unchanged revision and attempt. The same generator used for local workflows continues eligible items, waits for `WORKER_START_RATE` before reading and stepping the affected item, and stops when only holds remain. The remote run can remain `active` after n8n has finished that execution. Worker definition edits do not authorize execution of an already fenced item. An uninstalled worker is rejected at creation.

For Mac-only work, keep files, browser profiles, accounts, secrets and private input on the Mac. If a mixed remote batch needs a visible hold, use an installed local-only definition with a non-sensitive placeholder input; its text would otherwise be retained remotely. For a script that is never allowed to run remotely, the path in the remote manifest is only a placeholder, such as `/mac-only/normalize.mjs`; its contents are not needed there. For work that is wholly local, schedule it only against the local Hub.

An eligible remote worker that asks for human input keeps its exact checkpoint on the remote host. Open an SSH tunnel with equal local and remote loopback ports (example: `ssh -N -L 127.0.0.1:4322:127.0.0.1:4322 <remote-host>`). Open `http://127.0.0.1:4322/#session=<REMOTE_UI_TOKEN>` using the private `ui.token` from the remote Hub directory; the browser consumes the fragment on launch. Review the exact item in **Needs you**, or open **Workers** and select the run/item. If the n8n execution's wait budget has expired, use the [exact resume workflow](../workers/CONTRACT.md#run-from-n8n) against the remote HTTPS origin. A Mac-only hold is not an input checkpoint.

### Continue one held item after the Mac reconnects

1. Open the SSH tunnel above, review the exact remote item/revision, and start the local Hub and its own n8n. The same worker ID must be installed on the local Hub. Provide the remote `ui.token` through a private file on the Mac. Store the actual worker input as an owner-private JSON object in a different file on the Mac. For example, a local script takes `{"text":"Local input"}`.
2. With the local `HUB_DATA_DIR` (omit for the default Mac installation), set:

   ```sh
   export HUB_REMOTE_OPERATOR_ORIGIN=http://127.0.0.1:4322
   export HUB_REMOTE_OPERATOR_TOKEN_FILE=/absolute/private/remote-ui.token
   # Only when local n8n runs in Docker Desktop; use the actual local Hub port.
   export HUB_LOCAL_N8N_WORKER_ORIGIN=http://host.docker.internal:4321
   umask 077
   node hub/remote/local-transfer.mjs prepare REMOTE_RUN REMOTE_ITEM REVISION /absolute/private/input.json > /absolute/private/local-worker.json
   ```

   `prepare` reserves one unstarted item for this exact local Hub ledger and creates a single local run with the reserved ID and the same item/worker ID. It does not execute a worker. Repeat the same command and input after interruption; the remote reservation and local create are idempotent. Another Hub cannot claim the same hold, and that item cannot execute on the remote host even if its remote policy changes. The workflow file contains an exact resume, with no input payload in it. If canceling the remote run after preparation, also review the exact local run; remote cancel cannot stop a local execution that was already authorized.
3. Review and import `local-worker.json` as inactive into local n8n. Bind its HTTP nodes to the **local** Hub's Header Auth credential. Manually execute the exact continuation after approval. A repeated native execution of an already completed item reads its ledger and issues no new attempt. The continuation does not requeue retryable items automatically; inspect a failed or uncertain local item first. A local worker may legitimately take a subsequent step after an operator records an answer. The local Hub retains the result and private input.
4. After observing completion locally, record the link:

   ```sh
   node hub/remote/local-transfer.mjs record REMOTE_RUN REMOTE_ITEM
   ```

   The command verifies both Hub endpoints, reads the exact completed local item, and links its local ledger ID, run/item IDs, revision and attempt back to the remote item. Open the IDs under **Workers** in the local Hub to inspect the result. The remote item becomes `completed` at zero remote attempts, with evidence `operator_relayed_local_ledger`; this is an operator-mediated link, and the remote host does not receive the input, output or a local runtime credential. Repeating `record` returns the same result. If the local ledger was lost or restored to a point before this attempt, reconcile the original operation before any further execution; do not assign another ledger or rerun based only on the remote hold.

## Health and cost

Open **Connection settings** on the operator Hub over the SSH tunnel to see
the current listener and recovery observation from the host. This does not
test reachability from n8n. To display a monthly estimate, set both
`HUB_REMOTE_MONTHLY_ESTIMATE` (decimal amount, for example `12.50`) and
`HUB_REMOTE_ESTIMATE_CURRENCY` (ISO code, for example `USD`) in the private
remote service environment and restart the service. The Hub does not read
provider billing; absent or invalid estimates are shown as unknown.

Check authenticated worker and native n8n health separately. From a permitted host with the CA trusted and the token in a private file:

```sh
printf 'header = "Authorization: Bearer %s"\n' "$(cat "$WORKER_TOKEN_FILE")" |
  curl --fail --silent --show-error --config - https://workers.example.internal:8443/api/workers/health
```

`200` reports the HTTPS ingress is reachable with the runtime credential and the Hub recovery loop is ready. `503` means the remote Hub/recovery probe failed. Alert separately on certificate expiry, n8n `/healthz/readiness`, missing or invalid `/api/workers/catalog` setup, and an overdue or failed native execution in n8n. A successful health probe does not test an installed provider, prove the last workload succeeded, or guarantee a particular worker is ready. Keep Hub state and n8n workflow/data backups separate; rehearse restoration into isolated storage before using a backup.

No paid service is required to run the included rehearsal. For deployment, an existing host still costs electricity and backup storage: a host averaging **15 W** for a 30-day month uses **10.8 kWh** (illustrative **$2.16/month** at $0.20/kWh, before storage). For a rented host, price the instance, persistent disk, backup retention, DNS/networking and egress with the operator's chosen provider; no host was provisioned or quoted. Script and public-read workers have no model usage. Live Codex is off by default. Its existing persisted daily call cap bounds claimed calls, not provider spend; if enabled separately, use dedicated model credentials and the provider's billing limits.

### Optional remote reporting bridge

Run the existing [Grokbot reporting bridge](../../docs/reporting.md#outbound-consumer) on the same always-on host as remote n8n and the Hub (the bridge needs the Hub's private loopback endpoint). Set `HUB_DATA_DIR` to the remote Hub directory and `GROKBOT_STATE_DIR` to a new, separate persistent owner-private directory. Set `GROKBOT_OUTBOUND_URL` and `GROKBOT_OUTBOUND_TOKEN` in `/etc/automation-hub-remote/grokbot.env` only for an approved receiver that implements durable deduplication. The example [`automation-hub-grokbot.service`](automation-hub-grokbot.service) runs `watch` from that private environment file. It uses the reporter role on loopback and a separate outbound secret; the worker TLS listener never serves the feed. Retain the bridge checkpoint across restarts.

Check `systemctl is-active automation-hub-grokbot` for process health and run `HUB_DATA_DIR=/var/lib/automation-hub-remote node hub/report.mjs summary` as the Hub account for read-only source health. Compare the latest source cursor and feed ID with the receiver's last acknowledged event during normal operation; an active process alone does not prove delivery. For a failed service, check its private unit journal and reconcile the source/receiver before restarting a terminal failure. Transient interruptions retry automatically at the same idempotency key. `once` delivers events; it is not a liveness probe. A local rehearsal used a synthetic receiver only.

## Nod by n8n

Nod is a separate, single-owner personal assistant. Its [self-hosting guide](https://nod.n8n.io/docs/deploy/self-host/) describes access-token/HTTPS operation on an always-on machine; desktop-only schedules depend on the machine staying awake. It can be evaluated separately for personal assistant work on an owner-controlled test setup. The reviewed docs do not establish n8n workflow-version authority or compatibility with the Hub's revision-fenced worker ledger, handoff and reconciliation protocol. Nod is therefore not part of this remote deployment. Its [spending guide](https://nod.n8n.io/docs/use/spending/) distinguishes estimated model usage from provider billing, and [local models](https://nod.n8n.io/docs/connect/local-models/) can still involve trust checks with separate model costs. Documentation assessment only; no Nod installation, model call or connected account was used.

## Verification

Run `node checks/remote-rehearsal.mjs` with the pinned n8n image already cached, Node, OpenSSL and access to a local Docker socket. It creates a private test directory and an independently named internal Docker network and containers, then removes them. The production-mode path tests a real Docker-sandboxed script, explicit/default Mac-only holds, operator/runtime separation and authenticated TLS using a throwaway certificate. The reconnect path reserves and prepares twice, runs the exact native local continuation twice and records the same local completion twice. It expects one local claim, zero remote claims and no leaked local output. The bridge forwards to a synthetic receiver. In a separate Linux-container fixture on the isolated network, a published n8n schedule fires with the simulated Mac Hub stopped, finishes the eligible synthetic batch and reconciles a lost fixture reply without issuing a second attempt. The check reads the native execution record from that disposable n8n instance.

This is a local rehearsal with isolated Linux containers, not a deployment to a second physical host, a Mac power-off test or a test of personal credentials. Before relying on a real installation, repeat the schedule and role checks against the chosen server with the Mac disconnected and check the resulting native execution and exact worker results.
