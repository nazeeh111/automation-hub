# Mixed worker batch on macOS

Run from the repository root with Docker Desktop running, the cached
`docker.n8n.io/n8nio/n8n:2.49.8` image, the built Hub UI, and the repository's
Chromium installed:

```sh
npm run build
npm run browser:install
node checks/batch/run.mjs
```

The check emits redacted JSON on success, or a diagnostic on stderr and a
nonzero exit on failure. It uses a new randomly named, memory-backed n8n
container with a random loopback port, and a separate temporary `HUB_DATA_DIR`.
`BATCH_PROOF_TMP` can select a private parent for that temporary directory.
The Hub process uses the normal service entry point with fixture mode on.
The n8n workflow uses the Hub's dedicated runtime bearer; operator actions
use the separate UI session. The Hub reads the isolated instance with a
disposable API key. If a local `codex` is on `PATH`, or
`HUB_WORKER_CODEX_EXECUTABLE` names a trusted absolute executable, the check
also exercises the real CLI against the worker's local Responses fixture.

The first n8n execution splits 320 identities, runs the first group of eight,
and waits for the operator. The check kills and restarts Hub on the same
data and port during this persisted timed wait. It submits the script answer
inline and then the exact browser answer on its item page in the rendered Hub
via **Automation index → Needs you**. It checks the recorded receipt inline.
n8n wakes after its 65-second interval, reads the two exact queued items,
and advances the same execution without a handoff callback. It observes
the recorded receipt, reconciles the missing one, and repeats only the
effect proven absent. A separate native webhook wait lets the operator
cancel the 312 unstarted items at the
batch boundary; the proof explicitly releases that independent cancellation
gate.

After the operator reopens the run, a second n8n execution records an explicit
continuation for the same batch and processes all identities in 40 native
groups. Native HTTP transport retries reuse the same registration payload or
item revision. The check verifies that both native executions resolve to the
same batch, unrelated native scopes stay empty, and the selected execution
labels the worker linkage and independent native verification separately.
The check compares the first eight items with their original complete
records, verifies every normalized result and its attempt count, and checks
that one terminal item failure did not prevent the 319 successes. It restarts
the Hub once more, checks the final counts and exact failure record, and opens
the failed item in the UI. The n8n
execution status, wait nodes and group counts come from the isolated
instance's public execution API. The restarted fixture Hub points its CLI
worker at `/usr/bin/false` to produce the terminal failure deterministically;
the earlier CLI result, if available, is retained. Only the redacted summary
survives cleanup. `evidence.json` is the summary from a verified run; each
rehearsal emits its own instance-local workflow and execution identities.

See the [worker API contract](../../hub/workers/CONTRACT.md) and
[native Wait node](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.wait/).
