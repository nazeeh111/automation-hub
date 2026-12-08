# Automation Hub

A local-first macOS workspace for n8n. Pick a workflow, follow its connections, and inspect what happened at each node in an actual execution. Open Studio when you want Codex to build and test a new automation. n8n owns the workflow, triggers, schedules and runs.

[![Recorded dispatch workflow with an execution overlay and node evidence](docs/screenshots/dispatch-dark.png)](docs/verification.md)

*Recorded n8n execution, isolated sample workspace. The live library starts empty.*

## Open on your Mac

With Node.js 24.14+ and the Xcode Command Line Tools installed, run:

```sh
bash mac/hub install
bash mac/hub open
```

The installer places **Automation Hub Next** in `~/Applications`. The local observer keeps running when the window closes.

- **Explore a recording:** open the sample workspace to inspect a workflow and its recorded executions without connecting an account. It is separate from the live library.
- **Connect your workflows:** use [the n8n connection guide](engine/README.md) to connect your instance, or start a clean Docker engine. The default connection is read-only. Create the API key in your own n8n editor; the Hub never asks for your n8n account password.
- **Inspect a run:** select a workflow in the sidebar, choose its execution and select a node. A run uses its execution-specific graph. Outputs and errors are bounded, redacted previews; open the native editor for the complete provider record.
- **Build an automation:** choose **Add automation** and record the trigger, desired result and success criteria. [Studio](hub/studio/README.md) uses Codex and the installed n8n SDK to generate a draft. Review the diff, fixture substitutions and native execution evidence before authorizing that exact version for publication. [Authoring, repair and rollback](hub/author/CONTRACT.md).
- **Resolve a handoff:** **Needs you** opens the exact blocked item. Inspect the receipt before retrying an uncertain action. In the [320-item rehearsal](checks/batch/evidence.json), both n8n executions succeeded while one item deliberately failed. Eight completed items survived cancellation without rerunning.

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
