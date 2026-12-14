# Connect an agent

Start with the permission the client actually needs. These paths work independently. A client can use the installed Node scripts or the documented HTTP contracts. No hosted model, agent installation or public Hub port is required.

| Job | Grant | Verification |
| --- | --- | --- |
| Read counts and changes | Reporter, read only | Read a summary and resume the feed from its returned checkpoint |
| Receive reports | Separate receiver token and explicit URL approval | Preview the redacted events, then confirm delivery and replay handling |
| Draft, test and propose repairs | Dedicated author enrollment | List its own requests and the allowed workflow IDs |
| Change an existing workflow | Author grant for the observed native version | Inspect the granted version before submitting a replacement draft |
| Operate an approved version | Separate [live controls](#operate-a-published-workflow) grant | Confirm the run ID or the exact publication state in n8n |
| Bind a credential, publish, reconcile or roll back | Operator in Studio | Review the exact revision and the native result in n8n |

## Read reports

On the Hub host, use the bundled client.

```sh
hub="$HOME/Applications/Automation Hub Next.app/Contents/Resources/hub"
node "$hub/report.mjs" summary
node "$hub/report.mjs" events 0
node "$hub/report.mjs" outbound 0
```

After processing a page durably, retain its `nextCursor`, `feed` and `nextAnchor`. Supply them in that order after `events` to resume. Stop on a checkpoint conflict and verify the restored feed. For push delivery, go to **Connection settings → Reporting bridge**. Use a separate receiver secret and preview the data before enabling delivery. The legacy wire name `grokbot-v1` remains compatible with any receiver implementing [the acknowledgement contract](reporting.md).

## Propose an action

Open **Connection settings → Author clients**. Enroll one named client and give it access only to its own private credential. Use **Provider access** on a workflow to let the client inspect that specific version. For an example client named `workflow-companion` run these read-only checks.

```sh
node "$hub/author-client.mjs" workflow-companion list
node "$hub/author-client.mjs" workflow-companion grants
node "$hub/author-client.mjs" workflow-companion catalog
```

Use the [author protocol](../hub/author/PROVIDERS.md) for create, draft, test, monitor and repair. Reuse a request ID to recover a lost create response. Reinspect on a version conflict. Each new draft needs fresh test evidence. Revoking a client ends its authority and leaves the operator’s records intact.

Keep the UI token, n8n keys and worker runtime token private. Granting a local process unrestricted access to the operator’s files also gives it access to other private credentials. Use a separate account or equivalent filesystem isolation for an untrusted client. Direct [n8n MCP](https://docs.n8n.io/connect/connect-to-n8n-mcp-server/) clients use their n8n account permissions independently of Hub grants. Use that option only when the client needs direct n8n access.

## Operate a published workflow

An edit grant lets the client inspect and propose changes. Live controls are a separate decision for one provider on one published version. Existing grants keep their current permissions on upgrade.

1. Connect the observer and Studio to the same [managed engine](../engine/README.md). Keep the observer read-only. Enable `HUB_N8N_CONTROLS=1` and restart the Hub. Stop requires `execution:stop` on the Studio key. Start requires the server's native MCP connection, MCP visibility for the workflow and an enabled Schedule Trigger.
2. In **Provider access**, grant the provider access to the current version. Choose **Allow live controls** alongside its name.
3. Confirm `controlIds` includes the native workflow ID. Inspect `actions` before sending a command. These read-only checks use the same client as above.

```sh
node "$hub/author-client.mjs" workflow-companion grants
node "$hub/author-client.mjs" workflow-companion controls "$workflow_id"
node "$hub/author-client.mjs" workflow-companion controls "$workflow_id" "$execution_id"
```

**Stop** cancels the selected running or waiting execution. **Pause** suspends future triggers and leaves current runs alone. **Resume** restores only the version paused by that provider. If an operator subsequently changes the publication, the client must defer to the operator.

Follow the [command contract](../hub/author/PROVIDERS.md#optional-live-controls) for writes. A lost response is a reason to check the recorded command, never to create a new one. Use **Remove live controls** to retain draft access only.
