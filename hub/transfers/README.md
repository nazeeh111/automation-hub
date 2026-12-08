# Run a resumable transfer from n8n

The owner-installed `resumable-transfer` worker sends one approved staged file through the [scoped worker API](../workers/CONTRACT.md). It uses the destination profile below. Each approval grants one exact run/item, source fingerprint, operation, destination account, object and receipt. The workflow supplies only the worker ID, run ID, item ID and `{}`. Install it on the local Hub with a dedicated, operation-scoped destination credential.

The pinned n8n 2.49.8 HTTP Request node can make the individual protocol requests but sends the whole selected binary item or stream and does not maintain an offset checkpoint. The [async artifact pipeline](../pipelines/README.md) uses a single POST and a separate receipt read. The transfer worker uses the normal worker runtime credential, with no extra n8n scopes or node permissions.

## Install one approval on the host

1. Choose a fresh run ID (use a random suffix), an item ID, and a unique worker ID, for example `transfer.document`. Add this definition to the existing private `$HUB_DATA_DIR/workers-policy.json` `workers` array. Put the destination's HTTPS hostname in the policy's `hosts` array.

   ```json
   {"id":"transfer.document","kind":"resumable-transfer","description":"Transfer one approved document","placement":"local-only","maxStartsPerMinute":2}
   ```

2. Under `$HUB_DATA_DIR/transfer-approvals/transfer.document/`, create `approval.json`, `artifact.bin`, and `destination.token`, each owner-only (`0600`). Create an empty owner-only `checkpoints/` directory. Set `0700` on `transfer-approvals/`, the worker directory, and `checkpoints/`. Use a private local filesystem, regular nonlinked files, and a separate destination bearer with permission only for status, conditional write and receipt on this operation. Never enter that bearer in n8n. Example `approval.json` (replace the illustrative values with the exact approval):

   ```json
   {
     "version": 1,
     "runId": "upload-9bf57cb09ad842e694ab671b125639a1",
     "itemId": "one",
     "origin": "https://uploads.example.invalid",
     "accountId": "approved-account",
     "objectId": "approved-object",
     "receiptId": "approved-receipt",
     "length": 3,
     "hash": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
   }
   ```

3. Pre-provision the zero-offset resource at the destination. Its operation ID is the SHA-256 of the UTF-8 JSON array `["hub-transfer-v1", localHubId, runId, itemId]`. Read `localHubId` from `GET /api/workers/local-identity` using the local UI session. The [`transferOperationId`](worker.mjs) helper computes the same value. The destination must bind this resource and credential to the account/object and stable receipt ID you approved. Check **Connection settings → Worker setup** or `GET /api/workers/catalog` for `ready`.

   The worker uses only the exact HTTPS origin and standard port, and requires public IPv4 DNS resolution pinned to the connection. It rejects remote placement. A disposable test can explicitly allow `http://127.0.0.1:<ephemeral-port>` with the private process flag `HUB_WORKER_TRANSFER_LOOPBACK_FIXTURE=1`; leave that flag unset on the normal Hub.

## Start, review and continue in n8n

Use the normal [n8n worker setup](../workers/CONTRACT.md#run-from-n8n) and generate the inactive draft:

```sh
node hub/workers/n8n-workflow.mjs "$HUB_ORIGIN" --approved-run \
  upload-9bf57cb09ad842e694ab671b125639a1 one transfer.document > transfer-draft.json
```

Use `http://host.docker.internal:<Hub port>` for Docker Desktop or the exact loopback Hub origin for a host process. Bind **Automation Hub Worker Runtime** to the HTTP Request nodes. Once the exact approval and destination are ready, manually run the draft in n8n. For a disposable unconnected Hub, place `--unlinked` after `"$HUB_ORIGIN"`.

- A completed item records only `{ "status": "verified", "bytes": … }`. A PATCH acknowledgement or progress offset is insufficient.
- An interrupted or mismatched write stops the n8n execution and leaves the item in **Needs you**. **Check durable receipt** performs destination reads; a valid completed receipt finishes the item. It never replays bytes.
- For an incomplete upload, use **Verify checkpoint and queue continuation** on the exact item. The local operator action only queues a continuation after validating the authoritative prefix; it sends no bytes. If the run was canceled, restart the same run first. Use the existing continuation draft to step that exact item:

  ```sh
  node hub/workers/n8n-workflow.mjs "$HUB_ORIGIN" --resume \
    upload-9bf57cb09ad842e694ab671b125639a1 one > transfer-resume.json
  ```

- A changed approval, destination credential, staged-file identity/metadata, or checkpoint root fences the item. A changed source hash, response identity, offset/proof, or receipt holds the transfer. Keep the original host files and checkpoint; do not create a different run to retry an uncertain write. Resolve inconsistencies at the destination before considering a separate approval. Transfer approvals, artifacts, credentials and checkpoints are kept on the host and excluded from Hub backups.
- The worker uses the normal 12-second claim timeout, aborts in-flight I/O on cancellation and requires a current claim before each new request. Starts are counted in the durable rolling 60-second worker budget (2 by default, permitted range 1–4); rate-only changes keep that history. Only one read-only operator review runs at a time per Hub. n8n only retries the same step revision after a transport failure and cannot approve transfer continuation.

## Reuse the operation directly

```js
import { resumeUpload } from './hub/transfers/resumable.mjs';

const result = await resumeUpload({
  filePath: stagedFilePath,
  checkpointDir: privateCheckpointDirectory,
  origin: approvedOrigin,
  operationId: approvedOperationId,
  accountId: approvedAccountId,
  objectId: approvedObjectId,
  receiptId: approvedReceiptId,
  length: approvedBytes,
  hash: approvedSha256,
  bearer: scopedRuntimeToken,
});
```

Pin the exact origin, operation, account, object, receipt ID, byte length and SHA-256 before the first invocation. Load the bearer from the caller’s private runtime credential source; it must only grant status, conditional upload and receipt access for that account and operation. Use an owner-controlled regular source file and an existing owner-only (`0700`) checkpoint directory on a local filesystem. Keep the checkpoint directory and the same staged artifact across restarts. Copying only the approval, changing its fields, or deleting its checkpoint does not adopt a session with a nonzero offset. This API takes trusted paths and origins; do not wire them through directly from webhook or user inputs. TLS verification stays on; the explicit `allowInsecureLoopback: true` option permits cleartext only at `127.0.0.1` for the disposable rehearsal. Paths are fixed, redirects are never followed, and no credentials or file contents are persisted in the checkpoint.

Success is `{ status: 'verified', operationId, accountId, objectId, receiptId, length, hash }`. A `TransferHold` has a machine-readable `code`; local file or checkpoint I/O can also fail directly. Both stop further writes for the invocation. After an interruption or unknown PATCH acknowledgement, explicitly invoke with the same approval and checkpoint. Each invocation starts with reconciliation; it never blindly retries a write. Resolve an identity, offset or receipt mismatch against the destination before attempting any further write. After completion, another invocation does only the status and receipt reads. Serialize runs for the same operation; if callers overlap, monotonic checkpoint markers cannot overwrite newer evidence, and the destination must reject a stale conditional PATCH without accepting any bytes.

## Destination profile

The HTTP upload uses the `HEAD` and `PATCH` portion of [tus 1.0.0](https://tus.io/protocols/resumable-upload), for a pre-provisioned fixed-length resource initially at offset zero. The binding, prefix proof and separate receipt below are **required extensions for this operation**. A generic tus endpoint is not sufficient. No vendor media API has been qualified.

Every request carries `Authorization: Bearer …`, `Tus-Resumable: 1.0.0`, and the exact `Upload-Operation`, `Upload-Account`, and `Upload-Object` binding. The destination must authorize those identifiers against its resource and credential before any read or write. Identifiers use 1–80 ASCII letters, digits, underscores or hyphens.

| Request | Required response and guarantees |
| --- | --- |
| `HEAD /uploads/{operationId}` | `200` or `204` with binding, `Tus-Resumable: 1.0.0`, `Cache-Control: no-store`, `Upload-Length`, `Upload-Offset`, and `Upload-Prefix-SHA256` (lowercase hex SHA-256 of the durable committed prefix, including the empty prefix). The offset is the next uncommitted byte and remains readable after completion. |
| `PATCH /uploads/{operationId}` | Raw `application/offset+octet-stream` with exact `Content-Length` and negotiated `Upload-Offset`. The server must enforce offset comparison and commit exclusively with respect to other writes. A stale offset must reject the body without modifying the resource, such as `409`. A dropped request can commit a prefix; HEAD must report precisely that durable prefix. An ordinary complete chunk acknowledgement is `204` with `Tus-Resumable: 1.0.0` and the exact end offset. |
| `GET /uploads/{operationId}/receipt` | `204` with `Cache-Control: no-store`, binding, stable `Upload-Receipt`, exact `Upload-Length`, and lowercase `Upload-SHA256` computed from the stored final object. Issue the receipt only after durable completion for the exact approved object. |

The client checkpoints a write’s maximum offered offset before sending bytes, and retains the largest verified offset. On restart it requires the destination offset to be within those bounds **and** to prove the claimed prefix against the staged artifact. Completion requires the separate receipt; a final offset or PATCH acknowledgement alone does not prove the object was stored correctly.

## Resource bounds and rehearsal

- One source per invocation: 1 byte to 32 MiB, loaded into one bounded snapshot and independently fingerprinted before any destination request.
- At most 1 MiB per PATCH, 64 PATCH attempts, 65 status reads, and one receipt read per invocation. The HTTP budget is at most five seconds per request and 60 seconds from invocation start; the Hub's enclosing claim is shorter (12 seconds). Response headers are bounded to 8 KiB; response bodies are not loaded.
- At most 256 checkpoint markers per approval under serialized invocation. Checkpoints record only numeric accepted/offered offsets under a directory keyed by the approval. Preserve them for as long as the operation can be resumed. Reaching a bound holds the transfer.

```sh
node checks/transfers/rehearse.mjs
npm run build
node checks/transfers/worker-n8n.mjs
```

The direct check kills a disposable uploader with a PATCH outstanding after the destination has committed exactly 324,731 bytes. It verifies restart, mismatched bindings/offsets/prefixes/receipts, and a dropped final acknowledgement. Both checks compare every stored byte against a 2,508,169-byte source (the browser worker limit is 1,048,576 bytes).

The worker check uses the cached pinned n8n image, a uniquely named disposable container, local Docker, a freshly built Hub UI and project Chromium. Real inactive n8n workflows start and continue the worker. The check stalls the first PATCH until timeout, restarts the Hub process, exercises the local operator UI, checks exact nonoverlapping accepted ranges and an independent stored receipt, and verifies that remote placement, stale requests, changed approval/file, runtime approval attempts, and cancellation hold the exact work. Only disposable local credentials and a loopback destination are used. Destination restart and deployment against a real provider are outside these rehearsals.
