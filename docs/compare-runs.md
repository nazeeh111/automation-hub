# Compare two completed n8n runs

The dispatch recording has two successful executions. Only one produced a release CSV. Find the split that distinguishes them in the saved node reports.

## Try the offline recording

[Download the self-contained recording](https://github.com/nazeeh111/automation-hub/releases/download/v1.5.0/Automation-Hub-sample.html) and open it in a browser with JavaScript enabled. It reads only its bundled data.

To build the same file from a fresh checkout, use Git and Node.js 24.14 or newer with npm. Dependency installation needs registry access.

```sh
git clone --depth 1 --branch v1.5.0 https://github.com/nazeeh111/automation-hub.git
cd automation-hub
npm ci --ignore-scripts
npm run sample:build
```

The build writes `Automation-Hub-sample.html` in the repository root and prints its SHA-256 digest. Compare that digest with the one on the [release](https://github.com/nazeeh111/automation-hub/releases/tag/v1.5.0). Its [three recorded workflows](../hub/sample/README.md) use synthetic inputs. The viewer uses the app’s workflow components. It needs no Hub service or n8n account.

1. Open **Reconcile dispatch receipts**. It starts at run 1.
2. Choose **Run 2** under **Compare with**. The selected graph stays on run 1. Expand **Show all 9 rows** for the one-sided reports.
3. In **Snapshot**, choose **Run 2**. This changes the graph to the other execution and clears the comparison. Select **Receipt matches?** to inspect its recorded attempts. On a narrow screen use **Workflow graph** to open the graph.

| From the captured reports | Run 1 | Run 2 |
| --- | --- | --- |
| n8n status | Success | Success |
| Loaded → after deduplication | 10 → 8 | 7 → 6 |
| Receipt matches? · outputs 1 and 2 | 6 and 2 | 0 and 6 |
| Below hold threshold? · outputs 1 and 2 | 1 and 0 | 0 and 1 |
| Terminal labels | Released, Recheck queued | Held |
| Reported file | dispatch-release.csv · 73 B · Build release CSV | No file metadata recorded |

The second split emits one item in each run. Comparing totals alone misses the changed port. The runs used different workflow versions and different inputs. The recording cannot establish what caused the difference or whether another system received the file.

[View the comparison](screenshots/run-comparison.png) · [Reproduce the four native executions](../hub/sample/README.md#reproduce) · [Run the offline browser tests](verification.md#replay-the-demo)

## Read the live view

Choose a finished execution with another finished run in the same workflow history. Selecting **Compare with** requests the second saved execution through the existing observer. It issues no run, retry, draft or publication command. The main execution still refreshes as before. **Read comparison again** refreshes the other observation. Reconnecting can refresh both.

- P1 is the first main output. A slash separates attempts. Zero means the observer recorded an empty output. Missing reports, different port layouts and incomplete counts are labeled separately. The table lists only detected differences and evidence gaps among nodes reported in either run. It does not compare durations, raw payloads or every graph property.
- Node identity comes from saved execution IDs within one connection and workflow, then the saved node IDs. Equal names alone never establish correspondence. Changed definitions, different attempt counts and missing reports are distinguished from a change in matched counts.
- Check the two observation times and version IDs. Offline observations retain their original timestamps. If a record is partial, redacted, ambiguous or missing a saved execution graph, the comparison explains the gap. A gap is never converted into an empty output. An empty table cannot establish equal external outcomes.
- The selector identifies partial and last-known history even when no other finished run is available. If a chosen run disappears, the comparison clears. Choose it again after it returns. File names, recorded sizes, producing nodes, types and extensions are metadata. Equal names or sizes cannot establish that the files contain the same bytes.
- A change on one matched attempt counts even if a later attempt fails. Read the attempt statuses alongside the port totals. A different definition, unequal number of attempts or changed port layout cannot establish a change in matched port counts.

## Verify

```sh
node --test checks/run-comparison.test.mjs
npm run sample:build
node --test checks/sample-reader.mjs
```

The browser check needs Chromium installed by `npm run browser:install`. It opens the local file with networking off. The production graph suite separately exercises the app with a private temporary Hub and controlled data.

The [n8n execution list](https://docs.n8n.io/build/understand-workflows/understand-executions/view-executions-for-a-single-workflow) and [version history](https://docs.n8n.io/build/manage-workflows/view-change-history) answer different questions. This view compares saved observations without [replaying an execution in the editor](https://docs.n8n.io/build/understand-workflows/understand-executions/debug-executions). [Temporal's event history](https://docs.temporal.io/web-ui) is another example of inspecting a recording independently of the live system.
