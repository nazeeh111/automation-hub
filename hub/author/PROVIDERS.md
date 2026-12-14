# Author workflows from a provider

Grokbot, Codex, and other enrolled clients use the same loopback Hub API. An author provider can create and inspect its own requests, submit or replace a native n8n draft, run isolated fixture tests, and propose a repair. It can also inspect and propose a revision of an existing workflow whose native ID the operator grants. Review the draft, diff, fixture assertions and exact revision in **Studio → Automation requests** before approving any native changes.

## Enroll a provider

In the local app, open **Connection settings → Author clients → Manage author clients**. Enter a lowercase client name such as `grokbot`, `codex`, or `workflow-companion`. Enrollment creates its separate `0600` token in `~/Library/Application Support/Automation Hub Authors`, records the client in the private Hub registry, and takes effect immediately. Expand the enrolled client to copy the local CLI check command. The command and browser response contain no credential. You can connect a client before granting any existing workflows.

To revoke an entire credential, expand its client, choose **Revoke author client**, and confirm. The credential and its grants stop authorizing new calls immediately. The Hub also rechecks access before returning pending provider responses. Results already delivered and work already started can remain recorded. Studio keeps the requests and evidence for the operator. Enrolling the same name again starts a new credential with empty grants and no access to prior requests.

For a headless host or an alternate token path, run the enrollment CLI as the Hub operator. Choose an existing private folder with mode `0700`.

```sh
node hub/author/enroll.mjs workflow-companion /path/to/private/workflow-companion.token
```

Give each provider only its own token file and the local Hub origin. Keep the registry and operator/UI, native n8n, worker and reporter credentials in the operator’s protected workspace. Choose a private location the provider can read. On a production host, run the client in the same local network namespace as the Hub. An enrolled provider is separate from the outbound Grokbot report service and its reporter credential. Fixture or production authoring does not appear on the remote worker listener.

The CLI uses the standard token folder automatically. For a headless or custom enrollment, set `HUB_AUTHOR_TOKEN_FILE` to the existing private token file.

In a checkout use `node hub/author-client.mjs --help`. In the installed Mac app use:

```sh
HUB_RESOURCES="$HOME/Applications/Automation Hub Next.app/Contents/Resources"
node "$HUB_RESOURCES/hub/author-client.mjs" --help
node "$HUB_RESOURCES/hub/author/enroll.mjs" --help
```

The CLI discovers the origin from `HUB_DATA_DIR/endpoint.json`, or uses `HUB_AUTHOR_ORIGIN` when the provider cannot read the Hub directory. Its default data location is `~/Library/Application Support/Automation Hub Next`. Set `HUB_AUTHOR_TOKEN_FILE` to override the conventional token path. The client verifies that the private local service can prove possession of the enrolled credential before sending it as Bearer authorization. Raw HTTP clients can implement the same challenge described below. Configure Codex or Grokbot to call this local CLI from the user's own client environment. Enrollment creates no model login or hosted integration.

## Author from Codex

Open Codex in this checkout and invoke `$automation-hub`. The [project skill](../../.agents/skills/automation-hub/SKILL.md) uses the existing enrolled `codex` author role and your current Codex session. It requires no model API key. For use outside the checkout, install the same skill in your personal Codex skills directory. It discovers the installed Hub CLI or uses the explicitly configured `HUB_AUTHOR_CLI` path.

In **Studio → New request**, open **Use your Codex Desktop account** and choose **Save for Codex**. This shares the brief and at least one criterion with the selected Hub’s enrolled author. Review the prompt before sending it in Codex. For a remote Hub, select its connected workspace in Codex first. The link carries only a fixed instruction, deployment type and request ID. Keep the brief, credentials and host details out of the link.

[See the handoff with synthetic sample data](../../docs/screenshots/codex-handoff.png).

In that workspace, run `grants` and `inspect REQUEST_ID` as `codex`. Confirm the request is assigned by the operator before drafting. If the connection, request, source version or grants differ, stop. Resume the same request after a lost save. Return to Studio and select **Refresh progress** to review the draft and fixture evidence. The operator retains control of publication.

## Grant an existing workflow

Choose a workflow under **Author clients** to open its **Provider access** controls. You can also reach those controls by opening the current workflow in **Automations → Workflows**. Choose **Grant** or **Revoke** for an enrolled client. Connect Studio and the workflow observer to the same managed engine first. A grant records the current native version on that verified engine. To expose a newer version, inspect the current workflow again and grant the new version. Enrollment and grant changes take effect without restarting the Hub.

A provider can use its grant to inspect the projected workflow and propose a sibling revision for Studio review. Revoking the grant hides requests based on that workflow and their repair descendants from the provider and blocks further source inspection, drafts and fixture tests. Already recorded requests and evidence remain in the operator's Studio library. Only the operator can approve a new publication. Live controls can restore an existing version only after that provider paused it.

## Commands and API

Run `node hub/author-client.mjs PROVIDER COMMAND [ID]`. Mutation commands read one JSON object on standard input. Supply caller-generated UUIDs for request IDs and keep them for safe retries. Use the documented provider Bearer credential for the equivalent API calls.

| Command | API | Body or result |
| --- | --- | --- |
| `list [next-cursor]` | `GET /api/author?view=library` | The provider’s requests. Pass the returned `nextCursor` unchanged as the next argument until it is null. The HTTP API also supports `limit` and `q`. |
| `catalog` | `GET /api/author?view=catalog` | Supported node types and their latest installed versions from the pinned local image. |
| `describe NODE_TYPE [PART]` | `GET /api/author?view=catalog&type=NODE_TYPE&part=PART` | Official TypeScript definition and available parts. Omit `part` for the index. |
| `grants` | `GET /api/author?view=grants` | `{ provider, workflowIds, controlIds, controlProtocol, capabilities }` |
| `controls NATIVE_ID [EXECUTION_ID]` | `GET /api/author/controls/:nativeId` | Current actions, revision, latest command and recent runs. Use `?executionId=ID` for an exact run. |
| `control NATIVE_ID` | `POST /api/author/controls/:nativeId` | [Version-bound action](#optional-live-controls) with a stable command ID. |
| `workflow NATIVE_ID` | `GET /api/author/workflows/:nativeId` | Granted workflow’s version, active state and projected topology. Only known node types and allowed parameter choices appear. |
| `create` | `POST /api/author` | `{ id, request, criteria: string[], workflowId?, nativeVersionId? }`. For a granted workflow supply its freshly inspected version. |
| `inspect REQUEST_ID` | `GET /api/author/:id` | Own request detail with draft, isolated test evidence, and lifecycle receipts. Native before-values, binding details and editor links are reserved for the operator. |
| `draft REQUEST_ID` | `POST /api/author/:id/draft` | `{ expectedRevision, candidate }`. Use `null` for the first draft; for edits use the currently inspected draft revision. |
| `test REQUEST_ID` | `POST /api/author/:id/test` | `{ revision }` using the exact draft revision. |
| `monitor REQUEST_ID` | `POST /api/author/:id/monitor` | `{ revision }` using the publication revision. Returns health/drift and recent execution summaries. |
| `repair REQUEST_ID` | `POST /api/author/:id/repair` | `{ id, revision, request, criteria }` with a new request UUID and the parent’s publication revision. Pins the published workflow’s current native definition. Submit and test the repair as a separate draft. |

The challenge is a fresh 64-character lowercase hex nonce sent to `GET /api/identity?role=provider:<id>&challenge=<nonce>`. The returned `proof` is the lowercase hex HMAC-SHA256 of `hub-v1:<origin>:<nonce>` with the provider token string as the key. The client compares it before sending any secret. The HTTP server listens on `127.0.0.1`.

For example, run `node hub/author-client.mjs codex describe n8n-nodes-base.set` and then append `mode_manual.ts` to inspect assignment parameters. The catalog uses the same local Docker image as Studio and requires only an enrolled author credential. The returned definitions describe n8n parameters. The Studio fixture and expression limits below also apply.

A `candidate` has `summary`, `workflow` and `fixturePlan`. Use a native graph `{ name, nodes, connections, settings? }` with `settings.timezone` as the optional setting for a new workflow; a revision preserves the source timezone. Use supported n8n versions and node schemas from the pinned engine, with node fields `id`, `name`, `type`, `typeVersion`, `position`, and `parameters`. Studio accepts standard supported triggers, native transformation and branching nodes, HTTP requests, bounded Wait, and the [listed simulated integrations](../studio/CONTRACT.md). Provider expressions can read properties of the current `$json` item. Use no credential values, code, pin data or agent commands. The fixture plan contains `cases` and `checks` under the [Studio fixture contract](../studio/CONTRACT.md). A provider can supply its own test plan. Independently review what the assertions cover before approving the revision.

An edited draft clears the prior test. A stale draft or changed native baseline returns `409`; inspect again and review before resubmitting. Drafting a new workflow can run locally with Studio configured and no publication target. The operator binds the exact draft to the production target and retests in Studio. The provider role cannot stage or bind credentials, publish, activate, roll back, or reconcile native operations.

Run `node --test checks/provider-enrollment.test.mjs checks/author-provider.test.mjs` for the fresh loopback CLI exercise with a synthetic native API. Add `HUB_CHECK_PROVIDER_NATIVE=1` to send the edited Grokbot draft through the pinned Docker-backed Studio schema and a real isolated n8n fixture run. Both modes keep native publication mocked and use synthetic workflow data. Add `HUB_CHECK_PROVIDER_BROWSER=1` after building to verify the grant and revoke controls in Chromium. They do not call a hosted provider or a live workflow.

[View a local author enrollment in the synthetic onboarding fixture](../../docs/screenshots/author-client-setup.png).

## Optional live controls

Open a published workflow in **Provider access**. First grant access to an enrolled provider to inspect and propose edits. Review the current version, then choose **Allow live controls**. Select **Remove live controls** to keep edit access only. **Revoke** removes both. An edit or new version needs a new review.

`author grants` reports `controlProtocol`, `controlIds` and setup flags. Use the verified managed engine. Enable operator controls with `HUB_N8N_CONTROLS=1` and restart the Hub. Leave the observer key read-only. For Stop the separate Studio key needs `execution:stop`. An immediate production run requires native MCP, an enabled inputless Schedule Trigger and workflow visibility in MCP. A missing prerequisite withholds that action.

Use `author controls WORKFLOW_ID` to read the current revision, actions, latest five runs and last command. Append an execution ID to inspect one particular run, including an older run. Send one JSON object through standard input to `author control WORKFLOW_ID` with `action`, a new UUIDv4 `commandId` and the inspected `revision`. Record that object first. After a lost reply, inspect the state and retry only the identical object.

| Action | Effect |
| --- | --- |
| `start` | Run this published version once. Supply `triggerNodeName` when multiple schedule triggers are eligible. Check the returned execution ID separately. |
| `stop` | Include `executionId` for one currently stoppable production run of this exact version. Verify cancellation. Prior side effects can remain. |
| `pause` | Unpublish this version to suspend future triggers. Existing runs continue. |
| `resume` | Restore the exact publication this provider paused. A subsequent owner action invalidates that pause. Missed runs are not replayed. |

The Hub uses native APIs for effects. For the pinned engine, a read-only lookup of two publication events distinguishes manual changes that leave identical workflow versions and timestamps. Missing history withholds Pause and Resume. An uncertain command blocks further effects under its grant. The operator must verify n8n and any destination, remove live controls and explicitly approve the correct version again. Publication, credentials, arbitrary inputs, retrying failed runs and new grants stay under operator control.
