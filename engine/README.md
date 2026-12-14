# Connect the workflow visualizer to n8n

Automation Hub visualizes workflows, versions, executions, and projected schedules from the n8n instance you connect. n8n owns execution and scheduling. The default connection is read-only.

For continuous execution on another host, see [hosting options and deployment checks](../docs/hosting.md).

## If a key was saved in n8n and Hub still asks for it

The n8n editor creates the key. **Automation Hub Next → Connection settings** verifies and saves its value for the background service. The library accepts exactly `workflow:list`, `workflow:read`, `execution:list` and `execution:read`. A valid key with extra permissions is rejected before it is written.

For Studio, use a different key under **Studio and publication → Set up the publication connection → Check publication connection**. If you retained the full value of an existing key, you can use it here. Its required scopes are `workflow:create`, `workflow:read`, `workflow:activate`, `workflow:deactivate`, `execution:list` and `execution:read`. Add `credential:read` for credential-reference checks. Select **Verify and save Studio key**. After both saves, choose **Automation Hub Next → Restart Background Service** and check authoring setup. Provider enrollment and the ChatGPT sign-in are independent of both n8n keys.

## Use an existing n8n instance

1. In **Settings → n8n API**, use a Public API key with `workflow:list`, `workflow:read`, `execution:list`, and `execution:read`. Use an expiry appropriate for your installation.
2. Set `HUB_N8N_URL` to the exact n8n base URL, including any installation subpath. Use HTTPS, or HTTP on `127.0.0.1` or `localhost`. Set `HUB_N8N_API_KEY` to the scoped key. Leave `HUB_N8N_CONTROLS=0` and `HUB_N8N_MCP_TOKEN` empty. See [`service.env.example`](service.env.example).
3. For the installed Mac app, put these values in the private, user-owned `$HUB_DATA_DIR/service.env` (mode `0600`). Its default directory is `~/Library/Application Support/Automation Hub Next`. Restart the Hub with `bash mac/hub stop` and `bash mac/hub open`. For development, load the private environment when starting the Hub (for example, `node --env-file=/absolute/private/path hub/service.mjs`).
4. Open **Automations → Workflows**. The Hub discovers operations and scopes from the installed n8n API and shows the workflows visible to that key. Open native n8n for full workflow or execution data under n8n's own login.

Set `HUB_N8N_INSTANCE_ID` to a stable, unique identifier if this deployment may change URLs. Set `HUB_N8N_TIMEZONE` to the real n8n instance timezone when workflows inherit it. See the [observer reference](../hub/n8n/README.md) for coverage and schedule projection settings.

## Optional: start a dedicated local n8n engine

Use this only when you need a new n8n instance. It does not import an existing n8n installation. Start Docker Desktop, confirm `docker info` and `docker compose version`, and check that the Docker context targets the intended local socket:

```sh
docker context inspect --format '{{.Endpoints.docker.Host}}'
```

Before first start, check that `127.0.0.1:5678` is free and that neither `automation-hub-engine-local-n8n-1` nor `automation-hub-engine-local_data` already belongs to another deployment. Use the same project name on subsequent starts. Never point this setup at an existing fixture's container or data volume.

```sh
docker compose -p automation-hub-engine-local -f engine/compose.yaml up -d --wait
curl -fsS http://127.0.0.1:5678/healthz/readiness
```

Open `http://127.0.0.1:5678` and complete owner setup. Connect using the Hub's managed local n8n setup screen and a read-only Public API key, or configure the same key through `service.env` above. If changing the default port, set `HUB_ENGINE_PORT` for Compose and update the Hub URL and the [Mac installer editor port](../mac/README.md). The Compose timezone defaults to `Etc/UTC`; use `HUB_ENGINE_TIMEZONE` to change it.

The engine binds only to loopback and stays running after you close the Hub, editor, or shell. Docker Desktop must remain running. `automation-hub-engine-local_data` retains workflows, records, and n8n's encryption key. Use `docker compose -p automation-hub-engine-local -f engine/compose.yaml stop` to pause it. Keep the same volume when replacing the container and avoid `down --volumes`.

Docker console logs rotate at `10m` per file and retain three files. This bounds diagnostic log growth; it does not prune n8n execution records or the data volume. The setting applies when a container is created or recreated, not on a simple restart. Existing containers retain their previous logging configuration. See [Docker's logging options](https://docs.docker.com/engine/logging/drivers/json-file/).

Before applying this Compose revision to an existing engine, compare its current nonsecret settings with `docker compose -p automation-hub-engine-local -f engine/compose.yaml config`. Preserve the selected port, timezone and publication/scheduler mode. Recreating from the current file can apply other configuration changes, including the explicit publication and scheduler defaults below. Quiesce active work, retain a verified backup and use an approved maintenance window for that change; do not recreate a personal engine merely to enable log rotation. The Hub's separate private `service.out.log` and `service.err.log` are not controlled by this Docker setting.

The managed Compose image is pinned to n8n 2.50.9 by digest. For an existing 2.49.8 engine, use the [isolated backup and rollback rehearsal](../maintenance/README.md) before recreating the managed container. Once the upgraded engine is ready, update an existing `HUB_N8N_SCHEDULE_VERSION=2.49.8` entry in the private Hub `service.env` to `2.50.9` and restart the Hub. The connection setup preserves saved operator settings. After restoring a 2.49.8 backup, switch the setting back to `2.49.8`. Verify the inventory, recent runs, native MCP if enabled, and the next scheduled time before resuming work.

Studio's **Review cutover** requires synchronous trigger teardown. To opt in, set `HUB_ENGINE_PUBLICATION_OUTBOX=false` in the managed engine's persistent Compose environment and apply the configuration during an approved maintenance window. Keep using that environment for future Compose runs. This selects n8n's in-memory Schedule Trigger instead of its default durable scheduler. The default engine continues to support ordinary Studio publication and observation.

## Optional: enable supported native controls

For [provider controls](../docs/agents.md#operate-a-published-workflow), keep the observer read-only. Turn on controls in the Hub, grant the Studio key `execution:stop` only if needed, then approve a provider for one published version. Studio uses its own key for those actions. The following settings describe direct operator controls.

Set `HUB_N8N_CONTROLS=1` only for an operator who intends to send confirmed actions to n8n. Grant only the additional scopes that correspond to desired controls: `workflow:activate` / `workflow:deactivate` for Publish / Unpublish, `execution:retry` for Retry, and `execution:stop` for Stop. Publishing operates on an existing n8n version selected by the operator.

For Run, enable **Settings → Instance-level MCP** in the selected instance, provide its native bearer token separately as `HUB_N8N_MCP_TOKEN`, and explicitly make the workflow available in MCP. The Hub offers Run only if the installed native MCP surface supports it for that workflow and trigger. The Hub checks installed operations and key authority before dispatch; an older Swagger schema alone does not make a write available. A Run or Retry receipt is not proof of completion: follow execution status and reconcile an uncertain receipt in n8n before retrying.

On n8n 2.49.8, a production MCP run can report the current draft version ID even when running the published graph. When that metadata disagrees, check the captured execution graph in the run details.

## Optional: use Codex or OpenCode with native n8n MCP

From the repository root, run `node engine/bootstrap-clients.mjs` to install the [pinned official n8n skills](https://github.com/n8n-io/skills/tree/626f50fdf2934116eea2c5469339e03d2d524e83/skills) and both project-local MCP configs in the private, ignored `engine/.authoring` workspace. Rerunning verifies the installation without rewriting it. For a different loopback port, use an unused path, for example `node engine/bootstrap-clients.mjs engine/.authoring-bootstrap-custom 15678`.

1. In n8n, enable **Settings → Instance-level MCP** and open **Connect → API key** to obtain its native MCP bearer. Confirm the displayed Server URL matches the configured loopback URL ending in `/mcp-server/http`. Enable MCP only for workflows you intend to expose.
2. Supply `HUB_N8N_MCP_TOKEN` to the client's process from your private secret source. From the generated workspace, trust the project in Codex, check `/mcp`, and invoke `$using-n8n-skills-official`. For OpenCode V2, start `opencode --standalone` there, check `/mcps`, and invoke `@using-n8n-skills-official`.
3. Discover the installed tools and schemas before using them. `search_workflows` is a read-only check. Approve the exact change before writing, publishing, or executing.

The client workspace is independent of the Hub's observer key, Run toggle, and Studio publication key. Bootstrap does not modify n8n, credentials, or global client configuration.

## Optional: Studio publication and n8n workers

- **Studio:** See the [Studio guide](../hub/studio/README.md) for Codex and offline tests. To opt in to Studio's build, test, and approved publication flow, create a separate expiring Public API key on the dedicated managed n8n engine. Set `HUB_AUTHOR_N8N_URL`, `HUB_AUTHOR_N8N_CONTAINER`, and `HUB_AUTHOR_N8N_API_KEY` in the Hub service environment. Grant `workflow:create`, `workflow:read`, `workflow:activate`, `workflow:deactivate`, `execution:list`, and `execution:read`. See the [authoring contract](../hub/author/CONTRACT.md#host-configuration) for target requirements.
- **Workers:** To wire an n8n workflow to an owner-installed worker, create an n8n **Header Auth** credential with `Authorization: Bearer <runtime token>` from the Hub's private `$HUB_DATA_DIR/runtime.token`. For Docker Desktop, use `http://host.docker.internal:<Hub port>/api/workers/...` with the normal Host header and no Origin header; use `http://127.0.0.1:<Hub port>` for host n8n. This token is scoped to the Hub worker API. See the [worker contract](../hub/workers/CONTRACT.md#run-from-n8n) for import and resume.

## Verify and back up

`node checks/engine-live.mjs` uses the cached pinned n8n image with a random Compose project, volume, and loopback port. It proves read-only inventory and capability discovery, separate current/published/executed versions, native run observation, and persistence of data and the encryption key across restart and container replacement. It uses only disposable fixture credentials.

Add `--clients` to verify the bootstrap and both installed CLIs with disposable homes. It checks that a second bootstrap leaves files unchanged, both clients discover the router and workflow lifecycle skills only in the workspace, and native n8n accepts the fixture bearer and rejects an invalid one. The client check only discovers tools.

The [maintenance CLI](../maintenance/backup.mjs) requires a stopped SQLite container with auto-restart disabled for `backup-n8n`. For the managed engine, stop it and temporarily run `docker update --restart=no automation-hub-engine-local-n8n-1`; restore `--restart=unless-stopped` before bringing Compose back up, even if the backup fails. `restore-n8n` verifies a snapshot in fresh isolated storage. It does not replace the live volume. Treat snapshots as secret material.

References: [Docker install](https://docs.n8n.io/hosting/installation/docker/), [n8n API authentication and scopes](https://docs.n8n.io/api/authentication/), [n8n instance-level MCP](https://docs.n8n.io/connect/connect-to-n8n-mcp-server/).

## Execution capacity and history

The managed Compose engine accepts the following settings in its Compose environment. Recreate the service with the same project name and volume after changing them. Allow in-flight executions to finish first.

| Setting | Default | Effect |
| --- | --- | --- |
| `HUB_ENGINE_CONCURRENCY` | `-1` | n8n's regular-mode production execution limit. A positive integer queues excess webhook and trigger runs. Manual, CLI and sub-workflow executions have separate behavior. |
| `HUB_ENGINE_PRUNE` | `true` | Periodically prune finished execution history. |
| `HUB_ENGINE_HISTORY_HOURS` | `336` | Age threshold for pruning in hours. |
| `HUB_ENGINE_HISTORY_COUNT` | `10000` | Count threshold for pruning. Zero disables the count limit. |

Inspect the resolved deployment before applying it with `docker compose -f engine/compose.yaml config`. Keep the result private if you supply local overrides. Inspect live execution history in the n8n Executions view. The Hub worker limits govern worker steps independently. [n8n concurrency](https://docs.n8n.io/hosting/scaling/concurrency-control/) · [Execution settings](https://docs.n8n.io/hosting/configuration/environment-variables/executions/)
