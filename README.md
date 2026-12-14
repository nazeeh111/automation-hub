# Automation Hub

**Build, test and inspect n8n workflows on your Mac.** Draft a change with Codex, trace the path an execution took and review the exact version before publishing. n8n runs the workflows and owns their schedules.

[**Download the offline demo**](https://github.com/nazeeh111/automation-hub/releases/latest/download/Automation-Hub-sample.html) · [Install on macOS](#open-on-your-mac) · [Connect an agent](docs/agents.md) · [Verify the results](docs/verification.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dispatch-dark.png">
  <img src="docs/screenshots/dispatch-light.png" alt="The recorded dispatch graph splits matched receipts from short shipments. The selected release node reports one item.">
</picture>

*Run 1 released a CSV and queued two exceptions. The dotted paths show which connections carried data.*

## Compare two saved runs offline

Open the downloaded HTML file in your browser. It contains four real n8n executions with synthetic warehouse data. No installation, account or network connection is needed to explore them.

1. Under **Compare with**, select **Run 2**. Both runs succeeded, but the second held the shipment.
2. Find **Below hold threshold?** Each run sent one item. The first used output 1 and the second used output 2.
3. Switch **Snapshot** to **Run 2** to follow that branch. Open **Audit transfer ledger** (**Ledger** on a phone) and inspect **Reject ledger close** to see why the run failed.

[![Run 1 reports dispatch-release.csv. Run 2 reports Held. The comparison shows different output counts at both decisions.](docs/screenshots/run-comparison.png)](docs/compare-runs.md)

[Build the demo from source](docs/compare-runs.md) · [Reproduce the n8n runs](hub/sample/README.md#reproduce) · [Inspect the recorded evidence](hub/sample/evidence.json)

## Open on your Mac

Use macOS 13 or newer, Node.js 24.14+ with npm, Git and the Xcode Command Line Tools. Start Docker Desktop for local workflow tests or the managed n8n engine. [Upgrading an existing workspace?](mac/README.md) Back up [Hub and n8n](maintenance/README.md) separately first.

```sh
git clone --depth 1 --branch v1.5.0 https://github.com/nazeeh111/automation-hub.git
cd automation-hub
bash mac/hub install
bash mac/hub open
```

The installer builds **Automation Hub Next** in `~/Applications`. The observer stays running when you close the window. A [fresh library](docs/screenshots/first-use.png) is empty.

| Start here | What to expect |
| --- | --- |
| **Explore sample run** | Inspect the recording without touching your live library. |
| **Connect n8n** | [Connect a read-only key](engine/README.md) to see workflows and runs. Publication uses a separate key. |
| **Add automation** | Save a brief, start from a [recipe](docs/studio-recipes.md) or request an isolated test in [Studio](hub/studio/README.md). |
| **Run monitor** and **Needs you** | Find a failed step, review a pending decision or reconcile an uncertain result before retrying. |

## Give an agent an outcome

> Every weekday at 9 AM in America/New_York, list overdue open tasks from my tracker. Leave the tracker unchanged. Test one overdue task and one closed task. Show me the draft and results before publishing.

[Enroll the Codex author](hub/author/PROVIDERS.md#author-from-codex). In Studio, enter the brief and one [acceptance criterion](docs/automation-acceptance.md). Choose **Use your Codex Desktop account → Save for Codex**, then review and send the prompt in your connected workspace. **Build and test** uses the Hub host’s Codex login instead.

<details>
<summary>See a Studio handoff with a test criterion</summary>

![Studio showing a sample task count, a matching acceptance criterion and the Save for Codex action](docs/screenshots/codex-handoff.png)

</details>

For edits, open the workflow and choose **Propose revision**. Use **Provider access** to grant an author the current version. Review the diff and isolated test results. If credentials are needed, stage an inactive copy, bind them in n8n and verify the saved bindings in Studio. The operator approves each new publication.

For a published workflow, choose **Allow live controls** only if that provider should operate the reviewed version. It can start eligible runs, stop one execution or suspend future triggers. It can resume only what it paused. [Check permissions and verify an action](docs/agents.md#operate-a-published-workflow). Verify external delivery at its destination.

## Details

| Task | Guide |
| --- | --- |
| Run schedules while the Mac is off | [Private Linux host](cloud/README.md) · [Remote workers](hub/remote/README.md) |
| Connect Codex or another client | [Codex skill](.agents/skills/automation-hub/SKILL.md) · [Author API](hub/author/PROVIDERS.md) · [Native n8n MCP](engine/README.md#optional-use-codex-or-opencode-with-native-n8n-mcp) |
| Review an execution | [Workflow versions](hub/n8n/README.md) · [Worker checkpoints](hub/workers/CONTRACT.md) · [Reporting and replay](docs/reporting.md) |
| Operate and recover the Hub | [Architecture](docs/architecture.md) · [Repair and rollback](hub/author/CONTRACT.md) · [Backup and restore](maintenance/README.md) |
| Develop or report an issue | [Contribution guide](CONTRIBUTING.md) · [Security](SECURITY.md) · [Release checks](docs/verification.md) |

Automation Hub is [MIT licensed](LICENSE). n8n retains its own license.
