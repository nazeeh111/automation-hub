# Local n8n for Automation Hub Next

This deployment is a new, single-user n8n instance dedicated to this Hub. It exposes the production editor on `http://127.0.0.1:5678` and starts with no workflows or workflow credentials. The Hub can observe and publish approved Studio workflows to this same engine using separate scoped keys. Studio runs each native test in a fresh offline Docker container. n8n owns publication, schedules, and executions.

## Start a fresh engine

1. Start Docker Desktop. From the repository root, confirm `docker info` and `docker compose version` succeed and `docker context inspect --format '{{.Endpoints.docker.Host}}'` points to the intended local engine. Check that `lsof -nP -iTCP:5678 -sTCP:LISTEN` shows no listener. If necessary set `HUB_ENGINE_PORT` to another free port (1024–65535) and substitute it in every URL below. The default timezone is `Etc/UTC`; set `HUB_ENGINE_TIMEZONE` to change it.
2. **On first install**, confirm `docker volume ls --format '{{.Name}}'` does not contain `automation-hub-engine-local_data` and `docker ps -a --format '{{.Names}}'` does not contain `automation-hub-engine-local-n8n-1`. If either exists and you did not create it with this Compose file, stop and identify it. Do not repurpose an existing container, volume, or Docker project. In particular, `automation-hub-n8n-fixture` and `automation-hub-author-fixture` are separate from this deployment.
3. Start the pinned official image in detached mode:

   ```sh
   docker compose -p automation-hub-engine-local -f engine/compose.yaml up -d --wait
   curl -fsS http://127.0.0.1:5678/healthz/readiness
   ```

4. Open `http://127.0.0.1:5678` and complete owner setup in the browser. Confirm Workflows and Credentials are empty before connecting the Hub. Owner setup, API-key creation, and MCP authorization are deliberate operator actions.

The named volume `automation-hub-engine-local_data` contains n8n's SQLite database, generated encryption key, and any locally stored n8n data. Retain the entire volume, including `/home/node/.n8n/config`. Closing the Hub, editor, or terminal leaves the container running. Docker Desktop must remain running; the container restart policy is `unless-stopped`. Repeat the same Compose `up` to resume. Keep the same port and timezone environment on subsequent `up` commands. For an intentional pause, use `docker compose -p automation-hub-engine-local -f engine/compose.yaml stop`. Normal shutdown and upgrades should preserve the volume.

## Provision the Hub service

Use **Settings → n8n API** in the new instance for Public API keys. Assign expirations and create separate keys by role:

| Purpose | Settings and scopes |
| --- | --- |
| Observe workflows, versions and executions | `HUB_N8N_URL=http://127.0.0.1:5678`, `HUB_N8N_API_KEY` with `workflow:list`, `workflow:read`, `execution:list`, and `execution:read`. Match `HUB_N8N_TIMEZONE` to the engine. Keep `HUB_N8N_CONTROLS=0` for observation. |
| Publish Studio workflows after approval | Set `HUB_AUTHOR_N8N_URL=http://127.0.0.1:5678` and `HUB_AUTHOR_N8N_CONTAINER=automation-hub-engine-local-n8n-1`. Give the separate `HUB_AUTHOR_N8N_API_KEY` the scopes `workflow:create`, `workflow:read`, `workflow:delete`, `workflow:activate`, `workflow:deactivate`, `execution:list`, and `execution:read`. Keep the author key blank for observer-only use. |
| Discover native MCP tools or enable native Run in the Hub | `HUB_N8N_MCP_TOKEN` is a native instance-level MCP token, distinct from both Public API keys. MCP exposure is opt-in per workflow. Enable `HUB_N8N_CONTROLS=1` only to allow Hub controls; operation scopes and per-workflow capabilities still govern what the Hub offers. For observer-side publish/unpublish, retry or stop, the observer key also needs the corresponding `workflow:activate`, `execution:retry`, or `execution:stop` scopes. |

- **Installed macOS app:** merge values from [`service.env.example`](service.env.example) into `$HUB_DATA_DIR/service.env`, a regular user-owned file with mode `0600`. The default directory is `~/Library/Application Support/Automation Hub Next`; use the absolute custom directory passed when installing if applicable. Create a new file with `umask 077`; edit an existing file in place without discarding unrelated settings. Run `mac/hub stop` followed by `mac/hub open` to reload it. Do not put tokens in a LaunchAgent plist. Follow the [macOS installer guide](../mac/README.md) to select an absolute `HUB_AUTHOR_CODEX_BIN` for Studio or to set `HUB_MAC_N8N_EDITOR_PORT` if using a custom n8n port. Studio drafting uses the operator's existing Codex login when invoked.
- **Development:** put the same settings in the environment of the Hub server process (e.g. through a private env file with `node --env-file=/absolute/private/path hub/service.mjs`). The Hub resolves the URL as a base URL, not `/api/v1` or `/mcp-server/http`.
- **Workers:** the Hub creates `$HUB_DATA_DIR/runtime.token` after first start. In the n8n HTTP Request node on Docker Desktop, use `http://host.docker.internal:4321/api/workers/...` (or the actual Hub port in `$HUB_DATA_DIR/endpoint.json`). Use `Authorization: Bearer <runtime token>` via n8n's Header Auth credential and send no `Origin` header. Keep the normal `Host` header for `host.docker.internal`; the Hub accepts it only for its worker API and only with the runtime token. Do not use this token as a Public API key, native MCP token, or UI/reporter token. The worker contract is in [`hub/workers/CONTRACT.md`](../hub/workers/CONTRACT.md). `HUB_WORKER_CODEX_EXECUTABLE` is optional, takes a trusted absolute executable path, and only runs the synthetic Codex worker.

### Review, test, and publish in Studio

Create a request in the Hub, review the draft and its assertions, and run the native test. Studio starts fresh network-disabled n8n containers with disposable state; they do not share the production volume or receive the publication API key. Fixture receipts and any substitutions are part of the test evidence. After a passing test, approve the exact reviewed revision in Studio. The Hub attests the publication container and publishes through n8n's API. With the observer pointed at that same engine, the published workflow ID and active version appear in Workflows after refresh. For an existing workflow, Studio requires explicit approval to publish a separate sibling.

Studio verifies the production Compose project and its data volume. Ordinary restarts and container replacement with the same production volume preserve the publication target identity. An optional long-lived staging target can be explicitly configured with its own port, state, and keys; use the publication-target requirements in the [authoring contract](../hub/author/CONTRACT.md). Studio's offline tests do not require a staging engine.

## Point one local coding client at native MCP

In n8n, open **Settings → Instance-level MCP**, enable it, and copy the Server URL from **Connect**. It should end in `/mcp-server/http` on the loopback origin above. This guide uses n8n's API key tab for a local bearer connection; opening that tab the first time creates a personal MCP token. Provision it only on this new instance when you are ready. Use the connector's real permissions as the authority: a personal token can expose authoring and execution tools. Expose only the workflows you want MCP clients to operate on and leave auto-exposure off unless you intend it.

Merge one of these snippets in the working project's config, preserving other entries and adjusting the port if needed:

- **Codex:** [`codex-mcp.toml`](codex-mcp.toml) → `.codex/config.toml` in a trusted project. From that working directory, `codex mcp list` confirms config discovery; `/mcp` in a Codex session confirms connection and tools.
- **OpenCode V2:** [`opencode-mcp.jsonc`](opencode-mcp.jsonc) → `opencode.jsonc` or `.opencode/opencode.jsonc` in the project. Start `opencode --standalone` there with the token in your environment; `/mcps` shows connection status. The CLI `opencode mcp list` on a running service can show an empty or pending list briefly while the location loads.

Supply `HUB_N8N_MCP_TOKEN` in the chosen client's process environment through your private secret source. The installed Hub's `service.env` is separate and does not configure coding clients. The config snippets contain no token. A client launched from an existing GUI/background service might not inherit a Terminal export; the standalone OpenCode invocation uses the current shell environment.

### Official skills, project scope

Use the plain skills from the [official n8n repository](https://github.com/n8n-io/skills), which keeps the same instructions and examples without installing global client plugins or hooks. From an operator-selected, trusted n8n workspace:

```sh
# Use a fresh path for the upstream checkout; never overwrite existing skills.
git clone https://github.com/n8n-io/skills.git /absolute/path/to/n8n-official-skills
mkdir -p .agents/skills
for skill in /absolute/path/to/n8n-official-skills/skills/*; do
  destination=".agents/skills/${skill##*/}"
  if [ -f "$skill/SKILL.md" ] && [ ! -e "$destination" ] && [ ! -L "$destination" ]; then
    cp -R "$skill" "$destination"
  fi
done
```

Record the upstream revision alongside the copied skills if sharing them with a team. Both clients discover the directories under `.agents/skills`. Follow the upstream [activation guidance](https://github.com/n8n-io/skills#then-add-a-snippet-to-your-agentsmd): in the project's `AGENTS.md`, tell the client to load `using-n8n-skills-official` first for n8n work. In Codex invoke `$using-n8n-skills-official`; in OpenCode mention `@using-n8n-skills-official`. Check that the client lists it and that it opens the matching workflow lifecycle skill. For a non-mutating MCP smoke check, use `search_workflows` and `get_workflow_sdk_reference` on the selected instance.

## Verify and back up

`node checks/engine-live.mjs` runs a capability and recovery check using the cached pinned image, a randomly named Compose project and volume, and a free loopback port. It creates only disposable local fixture credentials. The check asserts an empty start, validates and creates an unpublished draft via native MCP, then drives Studio's request, draft, offline test, and approved publish through the Hub API. It verifies the exact published ID and active version in the Workflows observer on the same target, using its separate read-only key. A deterministic drafting fixture keeps model accounts out of the check. The check also verifies read access and encryption-key persistence after restart and container replacement. Add `--opencode` to verify project-only connection with the installed OpenCode V2 CLI in a disposable client home. On Docker Desktop, add `--worker` to check the worker route and access boundaries against a disposable Hub service.

For offline backup and verification, see [`maintenance/backup.mjs`](../maintenance/backup.mjs) (`backup-n8n` and `restore-n8n`). Its backup preflight requires a stopped SQLite container with auto-restart disabled, so stop this service, temporarily run `docker update --restart=no automation-hub-engine-local-n8n-1`, and back up the stopped container by name to a new private snapshot path. Restore the `unless-stopped` policy with `docker update --restart=unless-stopped automation-hub-engine-local-n8n-1` before starting Compose again, even if backup fails. The maintenance restore uses the captured image and fresh isolated storage for proof; it does not replace the production volume. Treat the snapshot as secret material. Avoid `down --volumes` on the production project.

Sources: [official Docker install](https://docs.n8n.io/hosting/installation/docker/), [n8n API authentication/scopes](https://docs.n8n.io/api/authentication/), [instance-level MCP](https://docs.n8n.io/connect/connect-to-n8n-mcp-server/), [Codex MCP](https://developers.openai.com/codex/extend/mcp), [Codex skills](https://developers.openai.com/codex/build-skills), [OpenCode MCP](https://opencode.ai/docs/mcp-servers/), [OpenCode skills](https://opencode.ai/docs/skills/).
