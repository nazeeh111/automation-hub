# Private Google Calendar write integration

This module is optional. Keep the existing Google read-only module and its private credential file working independently. The Hub never enrolls existing local or imported calendar events in Google sync; the event form must explicitly select Google for a new event. Google write sign-in requires `{ confirmed: true }`. All Hub routes below require the authenticated Hub UI role.

## Calendar service wiring

Import these exports from `hub/google/index.mjs`. Give write sync its own private `store.googleWrite` field; retain `store.google` (legacy read-only snapshot), local events, imported calendars and reminders separately.

| Call | Contract |
| --- | --- |
| `googleWriteStatus(directory, store.googleWrite)` | Safe status: `{ configured, setupAvailable, signIn, ready, syncedAt, pendingCount, conflicts, error }`. `signIn` is `null`, `'waiting'`, `'connected'`, or `'failed'`. `configured` means there is a matching private write credential. `ready` also requires an initial sync; use it to enable choosing Google on the new-event form. `pendingCount` excludes conflicts. |
| `beginGoogleWrite(directory, { confirmed }, store.googleWrite)` | Opens system browser and immediately returns `{ signIn: 'waiting' }`; keep polling the authenticated status, and sync once it connects to establish the baseline. |
| `disconnectGoogleWrite(directory)` | Removes the write credential and closes pending sign-in. Preserve `store.googleWrite`, so a later sign-in to the same calendar can reconcile unfinished work. |
| `googleWriteEvents(store.googleWrite, { editable })` | Safe calendar projections, including offline edits. `{ editable: configured }` explicitly controls editing affordances. |
| `queueGoogleWrite(state, { method, id, event, revision })` | Synchronously mutates the caller's working state. For `POST`, `event` is a normalized event from Calendar, `id` and `revision` are omitted; for `PATCH`/`PUT`, `id`, projected `revision`, and normalized `event` are required; for `DELETE`, `id` and projected `revision` are required. Returns `{ event }` or `{ removed: true }`. |
| `resolveGoogleConflict(state, id, { resolution, revision })` | Synchronously mutates working state; returns `{ resolved: true }`. Expose only resolutions advertised on the conflict, and include its `revision`. |
| `newGoogleWriteState()` | Initialize only when needed; use `store.googleWrite ??= newGoogleWriteState()`. |
| `syncGoogleWrite(directory, state, checkpoint, now = Date.now())` | Mutates the working state inside Calendar's exclusive store writer. `await checkpoint()` **must** atomically save the current owning store when called, including before outbound changes. The state object is retained and mutated in place; do not replace it or start a nested write lock in the callback. Returns safe Google write status, including sync errors. |

Wire `POST /api/calendar/google/connect` to `beginGoogleWrite`, the existing `POST /api/calendar/google/sync` to write sync if configured (legacy read-only otherwise), and `DELETE /api/calendar/google` to `disconnectGoogleWrite` when write credentials/sign-in are present. Wire `POST /api/calendar/google/conflicts/:id` to `resolveGoogleConflict`. Recommended status shape on the Calendar response is `google: { …legacy, write: await googleWriteStatus(...) }`. Stage `POST /events` only for `{ target: 'google' }`; route Google event `PATCH`/`PUT`/`DELETE` by the opaque `google:` ID, passing the explicit `revision` with the request (a query parameter is also suitable on `DELETE`). Use real Calendar normalization against the current write projection to supply `event`. Never forward arbitrary JSON to Google. Serialize Google sign-in/disconnection with Calendar sync and periodic retries, and never replace Google write state from a fresh legacy snapshot.

During migration keep the legacy view if the write view has never synced; once it has a baseline show write projections rather than duplicate legacy versions. When disconnected keep the last write view and offline edits available (read-only), and report any pending/conflicted items. A mismatched Google calendar requires reconnecting the original account; a read-only snapshot never seeds write IDs, versions, or baselines.

## Event and conflict UI

Google projections share the Calendar event shape: `id`, `sourceId: 'google'`, `title`, `description`, `location`, `start`, `end`, `allDay`, `timeZone`, `alarms`, `reminderMinutes`, `readOnly`, and additionally `revision`, `syncStatus: 'synced' | 'pending' | 'conflict'`. Use Google `alarms` for synced Google projections irrespective of editability. Pending deletions disappear from the calendar; conflicts are surfaced separately even if a side is deleted.

`conflicts` entries are `{ id, revision, reason, local, remote, resolutions }`. `local` and `remote` are safe event projections or `null` (deleted/absent); for a provider event that cannot be projected, the conflict reason still distinguishes it from a known deletion. Show both versions and label `null` appropriately. Available actions:

- `keep-google`: discard the queued Hub change and retain Google's current version;
- `keep-hub`: re-queue the Hub edits against the reviewed Google revision, preserving Google fields the Hub did not edit; if Google deleted the event, create a new Google event with a new stable ID;
- `keep-both`: leave Google's event alone and create a separate Google event with the Hub version.

Label resolutions that queue a Google write. A `409` means a stale UI revision or an unavailable operation; reload before asking the user to retry. The same review is required if Google changes again before a resolution reaches it. The Hub edits ordinary personal one-off events on the primary calendar. Recurrences, guest/invited events, locked copies and special Google event types are displayed read-only. Recurring occurrences are shown from 180 days before sync through 365 days after it; ordinary events are synchronized without a date filter. Existing Google reminder settings are left alone when the Hub reminder field is unchanged.

## Local setup

1. In Google Cloud, enable Google Calendar API and configure Google Auth Platform consent for your account (add yourself as a test user when applicable). Create an OAuth client with application type **Desktop app** and download its JSON.
2. Save the downloaded JSON as `calendar/google-desktop-client.json` under the Hub data directory. Ensure the directory is owner-only and the file is mode `0600`. Restart is unnecessary. Select the Calendar Google write sign-in control, confirm write access, and finish sign-in in the system browser.
3. Keep the Hub data directory and its backups private. The write refresh token is stored separately as `calendar/google-write-token.json` with owner-only access; access tokens stay in memory. Disconnect clears the Hub's stored authorization; use Google Account settings to revoke the Google grant. If Google expires authorization, sign in again to the same account. Google test-mode authorizations may expire.

The legacy `calendar/google-credentials.json` retains its existing read-only setup. No credential fields, OAuth provider response text, Google account identifiers, provider ETags or sync tokens belong in Hub route payloads or logs.
