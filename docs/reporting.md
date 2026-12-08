# Reporting from the local service

Run `node hub/report.mjs summary` or `node hub/report.mjs events` from this checkout while the Hub service is running. Closing the macOS window does not end the feed. The client reads the private endpoint file, verifies a fresh challenge, and uses **only the reporter credential**. Set `HUB_DATA_DIR` for a non-default installation.

For a separate local client, provision the contents of `reporter.token` using a private secret source. Send it in `Authorization: Bearer …` to these endpoints. It cannot access workflow bodies, run items, or mutation endpoints.

| Endpoint | Contract |
| --- | --- |
| `GET /api/summary` | Feed ID, latest cursor, counts of **recorded transitions** grouped by source/status, and latest known attention states for identifiable subjects. Counts are not totals of distinct successful effects. |
| `GET /api/events?after=0&limit=100` | Ascending cursor, time observed, source, kind, status, opaque subject (when available), unique event reference. Returns `feed`, `events`, `nextCursor`, `more`. Limit: 1–500. |

Persist `(feed, nextCursor, nextAnchor)` **after** committing downstream effects. Pass `feed`, `after`, and the non-null `anchor` on subsequent reads; keep reading while `more` is true. Use `(feed, reference)` as the downstream deduplication key. When there are no newer events the cursor stays in place. Replaying from zero returns retained events, including after restart. An unknown feed, a cursor ahead of the database, or an anchor that identifies a different event at the same cursor returns HTTP 409. Inspect the selected workspace or restored backup before resetting the downstream checkpoint.

The projection intentionally omits names, free-text messages, URLs, credentials, prompts and result payloads. An n8n execution status describes what n8n recorded. It does not prove a destination received a message or made a change. Attribution and item evidence stay in the operator's authenticated Automations view.
