# Automation Hub

Describe an automation in Codex, test it with sample data and approve the exact version in Studio. Automation Hub is a macOS window onto your n8n workflows. n8n owns the triggers, published versions and execution history.

[![Recorded dispatch workflow with an execution overlay and node evidence](docs/screenshots/dispatch-dark.png)](docs/verification.md)

*Recorded n8n execution, isolated sample workspace. The live library starts empty.*

## Open on your Mac

On macOS 13 or newer, install Node.js 24.14+ and the Xcode Command Line Tools. Start Docker Desktop to run the managed n8n engine. From a Terminal, install the release:

```sh
git clone https://github.com/nazeeh111/automation-hub.git
cd automation-hub
bash mac/hub install
bash mac/hub open
```

The installer places **Automation Hub Next** in `~/Applications`. The local observer keeps running when the window closes. Upgrading an initialized installation verifies a private Hub backup first. Back up [n8n and its encryption material](maintenance/README.md) separately. For continuous Linux execution, open **Connection settings → Set up continuous cloud execution**. The [VPS guide](cloud/README.md) covers SSH setup, model and worker connections, optional public webhooks, and switchback.

- **Explore a recording:** open the sample workspace to inspect a workflow and its recorded executions without connecting an account. It is separate from the live library.
- **Connect your workflows:** open **Connection settings** to check the observer, its read scopes, Studio and the worker catalog. Use the [connection guide](engine/README.md) for an existing instance or a clean Docker engine. The observer key is read-only; Studio publishing and worker execution use separate credentials.
- **Inspect a run:** find a workflow by purpose, favorite or status. Its summary separates the n8n outcome, terminal-node output and linked worker checkpoints. Select a node or recorded attempt for the evidence. Large graphs have a **Jump to node** control that restores readable scale. Choose **Published workflow** or an individual execution in **Snapshot** to inspect that exact graph.
- **Build an automation:** choose **Add automation**, describe the trigger and desired result, then choose **Build and test**. Leave acceptance criteria blank for Studio to propose checks, or supply your own. [Studio](hub/studio/README.md) uses Codex and the installed n8n SDK to generate a draft. Review the diff, fixture substitutions and native execution evidence before authorizing that exact version for publication. [Authoring, repair and rollback](hub/author/CONTRACT.md).
- **Resolve a handoff:** **Needs you** links straight to a failed execution, a Studio review, a worker checkpoint or an uncertain receipt. Check n8n and the destination before marking a lost Run or Retry reply reviewed. That records a decision without repeating the action. In the [320-item rehearsal](checks/batch/evidence.json), both n8n executions succeeded while one item deliberately failed. Eight completed items survived cancellation without rerunning.
- **Start with a recipe:** choose opportunities, research, inbox follow-up, newsletters, saved ideas or project monitoring. Fill in a Studio request or [export the runnable native workflow](docs/studio-recipes.md). Each export starts inactive, with editable inputs and rules.
- **Connect an authoring agent:** Codex or any client that implements the [Hub CLI or HTTP contract](hub/author/PROVIDERS.md) can draft and test workflows. Enroll each client under **Connection settings → Author clients**, then open a workflow’s **Provider access** control to grant it access. That client can inspect the workflow and submit an edit to Studio for testing and review.
- **Send reports to a connected receiver:** preview the redacted feed in **Connection settings → Reporting bridge**. Enable a compatible receiver when you want it to receive future events. [Delivery and replay](docs/reporting.md). For unattended operation, see [remote workers over TLS](hub/remote/README.md).

## Give an agent an outcome

Try this in Codex or choose **Add automation** on the Mac.

> Every weekday at 9 AM in America/New_York, check my project tracker for overdue open tasks. Put their links in a review list. Leave the tracker unchanged. Test one overdue task and one closed task, then show me the result before publishing.

Open the request in Studio. Review the exact draft, the timezone, the proposed checks and anything replaced by sample data. Bind service credentials in n8n. After approval, verify the published version and select a real execution to inspect its result. Use **Propose revision** on a workflow to start a change against the version you see.

[Agent access](docs/agents.md) describes how to connect a future client with separate reporting and author permissions. No extra agent or model service is needed.

In Codex, invoke the [automation-hub skill](.agents/skills/automation-hub/SKILL.md) to submit a draft and run its tests using the current session. In the app, **Create with Codex** opens the same Studio review flow. A model called by a running workflow uses its own n8n credential. [Model endpoints and verification](docs/model-endpoints.md)

[Choose acceptance criteria](docs/automation-acceptance.md) for the steps your workflow actually uses. A [new automation](docs/screenshots/studio-request.png) starts with a blank brief. **Reuse brief** copies a saved request and its criteria without inheriting its destination, credentials or approval. To organize your library, tag the workflow in n8n; those tags become the Hub’s purpose filters.


For agents working directly with n8n, use the [project-local MCP and official skills setup](engine/README.md#optional-use-codex-or-opencode-with-native-n8n-mcp). The Hub observes those native edits and runs too. A custom workflow can use any integration available in your n8n editor; Studio’s isolated test runner supports a narrower [set of nodes and fixtures](hub/studio/README.md#read-the-test-evidence). Uncovered behavior stays explicit at review.

## Details

| | |
| --- | --- |
| [Workflow and execution data](hub/n8n/README.md) | Discovery, versions, node evidence, projected triggers, freshness and optional controls |
| [Architecture](docs/architecture.md) | Local service, data owners, credentials and offline behavior |
| [Scoped workers](hub/workers/CONTRACT.md) | API, browser, script and Codex steps; item-level progress and reconciliation |
| [macOS setup](mac/README.md) | Installation, service settings and lifecycle |
| [Backup and restore](maintenance/README.md) | Separate, verified recovery of Hub state and n8n data |
| [Reporting](docs/reporting.md) | Authenticated, redacted, replayable events for another local client |
| [Verification and screenshots](docs/verification.md) | Reproduce the running interface and its n8n evidence |

Original Hub code is MIT licensed. n8n retains its own license.
