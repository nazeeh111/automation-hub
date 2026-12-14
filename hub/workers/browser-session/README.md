# Local browser sessions

Install a `browser-session` worker in the Hub's private `workers-policy.json` (mode `0600`). This is a production worker, independent of the synthetic fixture catalog. It runs only on the local Hub. The runtime passes `{}`; it cannot choose a destination, credentials, files, selectors, or scripts.

```json
{
  "version": 1,
  "hosts": ["portal.example.com"],
  "workers": [
    {
      "id": "portal.upload",
      "kind": "browser-session",
      "description": "Upload the approved intake summary to the authorized test account",
      "session": {
        "origin": "https://portal.example.com",
        "account": "authorized-test@example.com",
        "login": "/signin",
        "mfa": "/verify",
        "ready": "/account",
        "accountElement": "signed-in-account",
        "operation": {
          "type": "upload",
          "filename": "intake-summary.txt",
          "sha256": "<SHA-256 of the approved file>",
          "page": "/documents/new",
          "post": "/documents",
          "receipt": "/documents/receipt",
          "fileElement": "attachment",
          "keyElement": "operation-key",
          "submitElement": "submit"
        }
      }
    }
  ]
}
```

- Use an explicitly approved HTTPS origin on the policy's host list. An authorized disposable site can opt into `"loopback": true` with `http://127.0.0.1:<port>`; the operator still installs the policy, and the same browser safeguards apply. No other plaintext origin is accepted.
- Paths are literal, distinct, and have no query or wildcard. `login` and optional `mfa` support same-origin HTML forms, with ordinary GET/POST. The text in `accountElement` must exactly identify the configured account on both `ready` and the upload form. Use a test/sandbox account dedicated to this automation.
- JavaScript is off by default. To opt in, set `"scriptRoutes": ["/assets/form.js"]` with up to 12 exact same-origin external script paths. Browser rules allow only those script assets and the declared page/form requests. Inline scripts, fetch/XHR, frames, WebSockets, third-party content, unrelated downloads, and other subresources are blocked. Sites that need cross-origin SSO, arbitrary assets, inline scripts, non-form upload APIs, or other permissions are outside this configuration.
- Per-item approval is the default. An installed definition with `"approval": "standing"` pre-approves only its exact origin, account, operation, paths and file digest. For a standing download also specify `operation.sha256`; differing bytes are refused. n8n may act without a new approval on an already-authenticated profile. Missing, expired, or wrong-account credentials still hold the item for local sign-in; standing approval never logs in for the operator.
- For downloads, replace `operation` with `{"type":"download","filename":"copy.pdf","path":"/documents/export"}`. Hub reads the exact authenticated URL with the local browser's scoped session cookies. It checks actual content type and bytes, streams at most 1 MiB, and publishes to the private outbox without overwriting a different file. `.txt`, `.json`, and `.pdf` are accepted for uploads and downloads.
- The Hub creates `<HUB_DATA_DIR>/browser-sessions/<sha256(JSON.stringify([origin, account]))>` with private `profile`, `inbox`, and `outbox` directories. Place the approved upload in that exact `inbox`, owner-only and without links. Its bytes must match the policy digest. The result references the private outbox filename and content hash; it does not send file bytes to n8n. These account profiles and files stay local and are excluded from Hub backups.

## Open, verify, resume

1. n8n steps the exact item. The Hub saves its expected account and approved action, then waits. No browser write has started.
2. In the exact Handoff, choose **Open local Chromium**. The window uses only this origin and account's isolated profile. Enter login details and MFA in that window. The Hub API has no field for them. The window closes after a five-minute lease, at sign-in verification, or on run cancellation or Hub shutdown.
3. Choose **Verify sign-in and approve…** after reaching the account page, or **Verify sign-in and resume** for a standing authorization. Hub checks the exact window, run, item, checkpoint, revision, attempt, origin and account marker. This queues the next n8n step. Authentication persisted by the site can be reused in this profile; other items need their own approval unless their definition has standing authorization. If the site session expires, sign in again in the local window.

The upload must be an ordinary `multipart/form-data` form at the approved account's page, targeting the configured POST path. The `fileElement` and `submitElement` belong to that form. In authenticated readback mode, the `keyElement` also belongs to the form. Optionally name up to six `hiddenElements` for site-supplied fields such as a CSRF token. Hub verifies the account on the live form and sends the approved file and those fields once using the scoped browser session. For the authenticated readback mode, it also sends the opaque operation key in the configured hidden field. The write uses a dedicated, non-retrying connection so Chromium cannot replay it after a lost reply. The Hub durably marks the external-write phase before sending and does not resubmit after that phase starts.

For authenticated readback, the authorized site exposes a read-only, authenticated `GET <receipt>?operation=<key>` that returns `application/json` with `receiptId`, `operation`, `account` and `sha256`. A receipt completes the item only if the operation, destination account and file digest match. Missing, unauthorized, mismatched or unreadable receipts leave the write paused; they never authorize retry. If reauthentication is needed, the exact item offers local sign-in for the receipt check without reopening submission.

## Use the site's upload response

When the approved site returns a committed upload receipt directly in its native JSON response, replace `receipt` and `keyElement` with `responseReceipt` in the upload policy. A site that returns `{"document":{"ref":"doc-17","checksum":"<sha256>","owner":"authorized-test@example.com"}}` can use:

```json
"responseReceipt": {
  "id": ["document", "ref"],
  "sha256": ["document", "checksum"],
  "account": ["document", "owner"]
}
```

Use this mode only when the site documents HTTP 201 as successful creation of the uploaded file. Hub accepts HTTP 201 with an uncompressed `application/json` body up to 4 KiB from the exact authenticated POST. It checks the mapped digest against the approved file and uses the mapped identifier as the site receipt. The optional account mapping adds a response check to the required account verification on the live form. Only the selected receipt values and Hub's own operation identity are stored. The form uses its native fields and the site need not echo a Hub operation key.

A lost, incomplete, mismatched, or accepted-for-processing response leaves the item in **Needs reconciliation**. **Check durable receipt** can recover a receipt Hub already saved before an interruption. If no valid response was saved, inspect the approved site separately. Hub keeps the item paused and sends no second POST.

## Reproduce

On a locally signed-in desktop with the repository's Chromium installed:

```sh
npm run build
node --test checks/browser-session.test.mjs
node --test checks/browser-session-live.mjs
```

The live check exercises an operator-installed policy, distinct UI/runtime credentials, the rendered Handoff, a visible Chromium window with synthetic login and scripted MFA, actual multipart POSTs, deliberately lost replies, site-issued receipts, native response receipts with no custom operation field, and bounded downloads. It verifies exact replay, an unapproved asset, wrong destination and receipt accounts, session reuse after restart, and standing definitions with and without authentication.
