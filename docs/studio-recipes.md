# Runnable Studio recipes

In **Studio → New request**, choose a recipe starter. **Use starter** fills the editable request and acceptance criteria. **Download inactive workflow** exports a separate native n8n workflow with synthetic input and editable rules. These are independent actions; downloading does not record a request or send anything to n8n.

Open a **new** workflow in your n8n editor, use **Import from File**, and select the JSON file. Run it manually and inspect the last node's output. The export has no workflow ID, credentials, integrations, or external actions. It is inactive. Keep it inactive while reviewing the rules and testing your own changes.

## Export when browser downloads are unavailable

The same generator is shipped with the Mac app. It requires only the local Node.js used to run the Hub. From the project directory:

```sh
node hub/recipes/materialize.mjs --list
node hub/recipes/materialize.mjs opportunities > hub-recipe-opportunities.json
```

For the installed app:

```sh
node "$HOME/Applications/Automation Hub Next.app/Contents/Resources/hub/recipes/materialize.mjs" opportunities > hub-recipe-opportunities.json
```

The command emits JSON to standard output; it does not connect to n8n or install anything. Use the recipe ID from the chooser's **Export from the terminal** instructions or the list below.

## Edit fixtures and rules

In **Edit fixture records**, change the input batch in JSON Output. In **Edit rules**, change the settings in JSON Output (under `rules`). Dates are UTC calendar dates in `YYYY-MM-DD` format. Rule and tag values match exactly except where noted below.

| Recipe ID | Fields in each record | Rules and output |
| --- | --- | --- |
| `opportunities` | `title`, `category`, `url`, `deadline`, `eligibilityTags` | `categories`, `eligibilityTag`, `daysAhead`, `limit`. Includes both ends of the deadline window. Returns `shortlist` sorted by deadline with one entry per URL, and `exceptions` for unusable dates and eligible entries with unusable URLs. |
| `research` | `title`, `abstract`, `publicationDate`, `doi`, `sourceUrl` | `phrase`, `daysBack`, `limit`. Matches title or abstract case-insensitively; returns `digest`, newest first, with sources and excerpts. Deduplicates normalized DOI, falling back to URL for records without a DOI. |
| `inbox` | `threadId`, `relationshipTags`, `lastIncomingDate`, `replyNeeded`, `optedOut`, `closed`, `automated` | `relationshipTag`, `minAgeDays`. Evaluates the latest snapshot for each thread and excludes closed, automated, and opted-out threads. Returns `queue` with thread IDs, due dates, and reasons; no message bodies. |
| `newsletters` | `title`, `url`, `topic`, `editorialStatus`, `description` | `approvedStatus`, `sections` (topic → heading), `perSection`. Returns `markdown` and a separate `review` list. URL deduplication and caps apply per section in input order. An empty selection returns `no_content`. |
| `ideas` | `id`, `title`, optional `url`, optional `tags` | Ordered `routes` of `{ "tag": "...", "group": "..." }`, `fallbackGroup`, `ignoredQueryPrefixes`. The first matching route wins. Deduplicates links ignoring fragments and configured tracking parameters; notes use IDs. Returns `groups`, preserving the first item's ID and original URL. |
| `project-monitor` | `id`, `title`, `state`, optional `dueDate`, `lastUpdated` | `completedStates`, `blockedStates`, `staleDays`. Uses the latest valid snapshot per ID. Returns a status, counts, summary, `attentionIds`, and a `malformed` review list with input indexes. Blocked takes precedence over overdue or stale. No valid snapshots returns `no_data`; a completed-only batch is healthy. |

For a native trigger or integration, replace **Start manually** and/or **Edit fixture records** with your trigger, source, and a mapping step. Feed **Edit rules** one n8n item containing a `records` array and an `asOf` date for the date-based recipes. Aggregate a source that emits one item per record before that node. Keep **Edit rules** and its transform downstream; the result is one output item per input batch. Adding integrations or publishing in n8n is a separate action from this export and from Hub Studio's reviewed publication path.

## Reproduce the checks

```sh
npm run build
node --test checks/authoring-recipes-browser.mjs
node checks/recipe-n8n.mjs
```

The native check requires the pinned n8n Docker image already cached locally. It uses an isolated, network-disabled container with no mounts, imports inactive graphs, executes all six shipped samples plus rule edits and edge cases, and removes the container afterward. These executions verify synthetic fixtures and the exported transforms, not credentials, integrations, schedules, or production behavior.
