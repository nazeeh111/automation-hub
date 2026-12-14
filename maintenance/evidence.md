# Disposable maintenance verification — 2026-12-08

Rebuild baseline: `a9f5e94218692581074cff4f62750f9767cb335f`. The rehearsals used private fixture directories, fresh Docker volumes and separately named containers. They did not upgrade a personal installation, reuse personal state or activate a live workflow.

## Backup, key recovery and n8n upgrade

`HUB_CHECK_N8N_UPGRADE=1 node --test checks/backup-hub.test.mjs checks/backup-n8n.test.mjs` — **5 passed, 0 failed, 0 skipped**.
`node --test checks/core.test.mjs checks/reporter-recovery.test.mjs` — **5 passed**; role authentication, service ownership, preferences and redacted reporting survive the tested recoveries.

- Hub: refused a live lease and a separately held open file; restored the original preferences, UI and reporter role tokens, retained observations and redacted reporter events. Refused a changed payload.
- n8n 2.49.8: restored both a generated key from the writable layer and an explicit key on a mounted home. The isolated CLI recovered the exact synthetic credential value and workflow; both mounted marker files matched. A wrong key, a changed archive and an active shared writer were refused. The shared-writer check requests mount metadata only from unrelated containers. An empty instance restored with zero workflows and credentials.
- n8n 2.49.7 → 2.49.8: restored on the captured image first, then booted the candidate on the recovered volumes with no Docker network or published ports. The candidate reached readiness and recovered the same workflow, decrypted credential and mounted bytes. A second restore from the original snapshot verified recovery on distinct volumes with the original image. The source remained stopped.

Local image IDs:

| n8n | Image ID |
| --- | --- |
| 2.49.7 | `sha256:9a4c026b9d9be3bec7fb4c5a57aa1e768ec0e6e179f593581cf4fcad2b3a6fbd` |
| 2.49.8 | `sha256:3d3bfb245ba83549f1cacd24b7798daae1364008162d32efa40b5adfe5a8646e` |

## macOS data compatibility and window lifecycle

`bash mac/hub build`, then `HUB_MAC_PREVIOUS_BUNDLE=<signed baseline app> node checks/mac-smoke.mjs` — **passed**. The check built the prior signed app from the exact baseline above, wrote preferences through its service using a private LaunchAgent, and started the candidate bundle against the same fixture directory. The candidate used a different process and retained the original UI token and preferences. WKWebView opened the workflow and executed graph, showed the captured node output and separately labeled the external effect unverified; light/dark appearance and editor handoff passed. Closing and reopening the window kept the candidate service PID and authenticated health unchanged. No installer cutover was exercised.

Candidate JavaScript: `index-C3mAbZQ9.js`, SHA-256 `2bd7c252696e34e9c223010b21ee911b31d0fb425f28580a045cb6e4f4da4257`.

## 320-item failure and restart batch

`npm run build` and `node checks/batch/run.mjs` — **passed** in a separate source snapshot. The native origin reached both waits, eight completed records survived unchanged, 312 unstarted items were canceled and reopened, and the native continuation ran 40 groups of eight. The Hub finished with 319 successes and one terminal CLI failure. After a second forced Hub restart, the exact failure, final counts and correlation remained available, and the rendered worker item still showed the terminal error. The real CLI used a local synthetic Responses fixture.

[Run `batch-9011cd59-900`](../checks/batch/evidence.json); tested JavaScript: `index-DDmmNLU_.js`, SHA-256 `e75e3b4138d9e40ee0776ab4e3e61e774e35ba1e50c8abffed7781645a38e78b`.

See [the recovery runbook](README.md) and [the batch check instructions](../checks/batch/README.md).
