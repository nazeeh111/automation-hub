# Acceptance criteria for an automation

Start with one sentence: **when this event arrives, use these inputs to produce this result at this destination**. Give one concrete input and its expected output. In Studio, **Add a test case** appends an editable criterion without replacing the ones you wrote. Choose cases that could change whether you trust this workflow; a read-only calculation does not need a write receipt.

To specialize a previous automation, choose **Reuse brief** on its Studio request. Edit the goal and criteria, then save it as a new request. It starts without the previous workflow binding, test result or publication approval. Use **Propose revision** from the library instead when the intent is to revise that specific workflow and version.

| Boundary | Discriminating test | Passing observation |
| --- | --- | --- |
| Model endpoint | Run known inputs through each approved model contract, then return a rate limit and an invalid credential. | The expected output comes from the intended provider. A denied request stops at that step. Compare task quality separately across representative inputs. [Endpoint proof](model-endpoints.md) |
| Trigger | Deliver one event twice, or schedule across the relevant timezone transition. | One intended operation per source event. For a schedule, compare native start times with the intended local times. A projected start is not an execution. |
| Source and transformation | Supply a valid record, an empty batch, and a malformed record beside a valid one. Include a second page if the source paginates. | Values and counts match independently calculated expectations. Missing input, an incomplete page and an empty source remain distinguishable. |
| Permission | Use a different account, expired authorization, or the right account with the wrong destination. | The write is withheld. The hold identifies the required account or scope without putting credentials in the request, graph output or report. |
| Artifact | Compare source and destination bytes; change the file after approval. Test the actual supported size and type. | The approved digest and size match. Changed bytes require fresh authority; metadata alone does not prove delivery. |
| Human input | Answer one of two paused items. Try a stale checkpoint or a superseded draft. | Only the selected item and revision can advance. The other item's state and receipt are unchanged. |
| Asynchronous work | Return `pending` more than once, restart during the wait, then return success or terminal failure. | The provider’s job identity is retained. Polls are bounded. Only terminal success reaches the delivery step. |
| External write | Accept the write but drop its reply. Also try a missing receipt and one from another operation. | The destination records the intended number of writes. A matching receipt resolves the original operation; ambiguous writes stay held. |
| Throughput and cost | Exhaust a rate or spend limit midway through a mixed batch; cancel and restart it. | Unstarted items keep their identities. Rate-limited work respects the retry time, and completed or already charged items are not recreated. |
| Revision and cutover | Edit the original after drafting, lose the replacement activation reply, or request rollback. | Stale approval is rejected. Old and new triggers do not overlap during exclusive cutover; reversing an unresolved write is withheld. Already-running work remains attributable to its executed revision. |
| Reporting and recovery | Disconnect the observer or receiver, restart, then replay from the last acknowledgement. | Cached observations retain their time. Replay preserves the delivery key, one receiver receipt and the exact authorized item link. No report authorizes a command. |

### What counts as evidence?

- **Studio:** open the draft’s [acceptance criteria evidence](screenshots/studio-criterion-evidence.png). Compare the expected value with the actual assertion for the current draft revision. A passing isolated test can still have criteria requiring separate verification.
- **n8n:** inspect the execution ID, executed graph, node attempts and captured outputs. This proves what n8n ran. Use native integrations for the real credential and provider-specific parts of a workflow.
- **Destination:** match the returned object or receipt to the account, operation and approved content. For a read-only workflow, compare its result with the source snapshot instead.

Before publishing to a real account, replace synthetic inputs with an authorized sandbox item and test the actual trigger, credential, file size and receipt contract. If a provider offers neither an idempotency key nor an attributable lookup after a lost reply, automatic retry is not a valid acceptance criterion; route the item to review.

[Studio test boundaries](../hub/studio/README.md#read-the-test-evidence) · [Execution and worker limits](../hub/workers/CONTRACT.md) · [Reproducible verification](verification.md)

**Runnable example:** [asynchronous artifact pipeline](../hub/pipelines/README.md). It submits a job, polls with a fixed budget, transforms a binary artifact and reads the stored destination receipt. Its failure cases include denial, a mismatched receipt, and a pending job that never finishes.

| If the workflow uses… | Rehearsal | What remains specific to the destination |
| --- | --- | --- |
| Sources, rules or multiple pages | [Native recipe tests](studio-recipes.md#reproduce-the-checks), `studio`, `http` | Test real page cursors, ordering, deletion and malformed source records. Studio does not certify arbitrary HTTP pagination. |
| Timers, incoming events or callbacks | `discovery`, [native `ingress` verification](../hub/studio/NATIVE-INGRESS.md) | Validate the actual public ingress path, provider signature or other authentication, delivery policy and configured timezone. |
| A credentialed action | `credentials`, `handoff` | Bind only the intended account in n8n or the local profile. Verify the actual scope and target; the fixture credential belongs only to the rehearsal. |
| Files, processing jobs or uploads | `artifacts`, `ingress`, `handoff` | Check the destination’s size, type, offset protocol, time limit and stored-object receipt. A successful bounded sample does not establish arbitrary media support. |
| Fan-out, external writes or recovery | `http`, `batch`, `publication` | Match the provider’s idempotency/reconciliation behavior before retrying. Establish how a failed item affects the rest of the batch. |
| Status delivery, backups or unattended execution | `reporting`, `restore`, `remote` | Compare acknowledgements at the real receiver and restore on the intended deployment. Verify a scheduled run there with the Mac disconnected. |

### Run the relevant checks

```sh
npm run acceptance -- --list
npm run acceptance -- studio http artifacts reporting
```

Use `npm run acceptance -- --all` on a logged-in Mac for the complete set of listed rehearsals. Install the locked project dependencies and Chromium first. Docker checks require the cached image pinned in `engine/compose.yaml`; the `restore` group also needs the prior image listed in the [upgrade rehearsal](../maintenance/README.md). The authoring and mixed-batch proofs use the installed Codex CLI with a local response fixture. Each group stops on failure. The runner clears live `HUB_*` and `GROKBOT_*` settings. It neither installs workflows in your personal n8n nor sends reports to a production receiver.

To check the configured ChatGPT login and live model generation, run `npm run build` followed by `node checks/author-proof.mjs --first-use --live-codex`. This sends a synthetic heartbeat brief through the real Codex CLI, checks independently specified outputs in disposable n8n containers, and keeps the draft local.
