---
name: automation-hub
description: Use Automation Hub from Codex to draft or test n8n workflows, revise a granted workflow, or check a Studio publication and propose a repair. Use when asked to work through the local Hub or with a Hub request or native workflow ID.
---

# Automation Hub

Use the enrolled `codex` author and the current Codex session. The Hub verifies the author credential automatically. Keep tokens and credential files out of tool output, prompts, and workflow data.

Use `HUB_AUTHOR_CLI` when set. Otherwise use the installed client or the checkout copy:

```sh
hub_cli="${HUB_AUTHOR_CLI:-$HOME/Applications/Automation Hub Next.app/Contents/Resources/hub/author-client.mjs}"
if [ -z "${HUB_AUTHOR_CLI:-}" ] && [ ! -f "$hub_cli" ] && [ -f hub/author-client.mjs ]; then
  hub_cli=hub/author-client.mjs
fi
node "$hub_cli" --help
```

Pass `codex` before the command. Preserve `HUB_AUTHOR_ORIGIN`, `HUB_DATA_DIR`, and `HUB_AUTHOR_TOKEN_FILE`. If discovery or authentication fails, check the selected endpoint and ask the operator to verify enrollment. The author role has its own token and uses no model API key.

## Draft or revise

- “Build a daily queue digest and test it on synthetic items.” Use `create` with a new UUID, the brief, and observable criteria. For the candidate and fixture schema, read `author/PROVIDERS.md` and `studio/CONTRACT.md` beside the resolved client. Run `catalog` for supported node types and `describe NODE_TYPE` for the latest installed definition. For a resource, operation or mode, pass its listed file as the next argument to `describe`. Use the pinned official n8n skills for workflow conventions.
- “Revise workflow `WORKFLOW_ID` to include the total.” Run `grants` and `workflow WORKFLOW_ID`. Use the returned native ID and version in `create`. A listed grant does not prove access to the current version. If `workflow` rejects access, report the blocker and ask the operator to grant Codex the current observed version in **Provider access**. For a request to revise the current workflow, report any recorded evidence from the older draft without rerunning its tests as a substitute. Identify behavior withheld by the projected source.
- Inspect a request before replacing its draft. Use `draft REQUEST_ID` with the inspected `expectedRevision` or `null` for its first draft. Test the exact returned draft revision. Review checks and untested criteria individually. Missing evidence stays unknown even when other checks pass; distinguish fixture output from a live effect.
- On a conflict or lost reply, inspect before retrying. A draft conflict calls for reconciling with the retained edit. After a grant refresh, compare the newly inspected native version with the request’s pinned version. If it changed, create a new revision request for the current version. A refreshed grant does not update an older request’s pin. Reuse the same UUID to recover a lost `create` reply. Leave binding, publication, and uncertain native operations for the operator in Studio.

## Monitor or hand off

“Check whether the published digest is healthy and propose a fix if it drifted.” Use `inspect` to identify the publication and `monitor` with its publication revision. Report the recorded health, drift and recent executions. Use `repair` with a fresh request ID and that publication revision when asked to propose a fix. Draft and test the resulting request separately.

Monitoring reads Hub evidence. Outbound reporting uses a separate reporter integration. For an action or uncertain result that needs an operator, identify the exact request, revision, execution, or checkpoint and the action needed. Report which criteria passed, failed or lack evidence.
