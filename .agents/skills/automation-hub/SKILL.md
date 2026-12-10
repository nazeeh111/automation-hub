---
name: automation-hub
description: Use the installed Automation Hub author CLI from Codex to create requests, inspect granted n8n workflows, submit native drafts, run isolated tests, or monitor published workflows for their owner.
---

# Automation Hub

Use the local Hub's enrolled `codex` author role. This uses the current Codex session and the Hub's existing provider credential. No model API key is required. Keep credential files and their contents out of tool output, prompts, and workflow data. The Hub verifies the provider identity itself.

Use the installed client at `$HOME/Applications/Automation Hub Next.app/Contents/Resources/hub/author-client.mjs`. For a checkout use `hub/author-client.mjs`. Honor an explicitly supplied client path in `HUB_AUTHOR_CLI`. The CLI discovers the local endpoint and token by default. Preserve the user's `HUB_AUTHOR_ORIGIN`, `HUB_DATA_DIR`, and `HUB_AUTHOR_TOKEN_FILE` overrides.

```sh
hub_cli="${HUB_AUTHOR_CLI:-$HOME/Applications/Automation Hub Next.app/Contents/Resources/hub/author-client.mjs}"
if [ -z "${HUB_AUTHOR_CLI:-}" ] && [ ! -f "$hub_cli" ] && [ -f hub/author-client.mjs ]; then
  hub_cli=hub/author-client.mjs
fi
node "$hub_cli" codex grants
node "$hub_cli" codex list
```

Use the [provider guide](../../../hub/author/PROVIDERS.md) for the full command contract when working from the checkout. The bundled guide is next to the installed client at `hub/author/PROVIDERS.md`. For node design, use the installed pinned official n8n workflow skills as the source of truth for node parameters and versions.

- For a new brief, generate a UUID and call `create` with `{id, request, criteria}` on stdin. Derive observable criteria from the user's brief. Ask only for missing essential behavior, target identity, or authorization.
- For an existing workflow, run `grants` and `workflow NATIVE_ID`. Use its exact `workflowId` and `versionId` as `workflowId` and `nativeVersionId` in `create`. If access is absent, direct the operator to the workflow's **Provider access** control.
- Use `inspect REQUEST_ID` to read current state. Submit `draft REQUEST_ID` with `{expectedRevision, candidate}`; use `null` for the first draft or the current draft revision for an edit. The candidate contains `summary`, a native `workflow` graph, and `fixturePlan` with `cases` and `checks`. Use synthetic fixtures. Submit `test REQUEST_ID` with `{revision}` from the exact draft's response.
- To monitor a published request, use `monitor REQUEST_ID` with `{revision}` from its publication. For repair, use `repair REQUEST_ID` with a fresh `id`, that publication `revision`, `request`, and `criteria`. Draft and test the resulting request separately.
- On a stale write or lost response, inspect current state before retrying. Reuse the request UUID when repeating a create whose response was lost. Report the request ID, exact tested revision, observed assertions and remaining review. Leave credential binding and native publication to the operator in Studio.
