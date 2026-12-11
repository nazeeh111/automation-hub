# Native Studio integration

`hub/studio/service.mjs` exports:

```js
await studioCapabilities()
// { configured, isolated: true, nodeTypes, engineVersion?, reason? }

await createStudioDraft({ directory, request, criteria, currentWorkflow, monitorEvidence })
// { summary, workflow, checks, untestedCriteria, cases, validation, boundaries, sourceReview?, proposedCriteria? }

await testStudioDraft(draft)
// { passed, executionId, instanceId, checks, cases, method, diagnostic, httpRequestEvidenceVersion?, invocationEvidenceVersion? }
```

`directory` is the caller's private authoring data directory for transient
files. `criteria` is the saved ordered string array. For an empty array, the same Codex response supplies `proposedCriteria` and the fixture plan. Each proposed criterion must contain 1–600 characters and the list must contain 1–12 items. Both other context
fields can be omitted. Errors carry `status`, `code`, and `message`.

`currentWorkflow` and `monitorEvidence` are local inputs. Before calling Codex,
Studio constructs a new projection using anonymous node labels, installed node
types, bounded main-flow connections, and explicitly allowed settings and
parameter choices. It sends no arbitrary source strings, parameter keys, nested
values, node labels, or execution data. URLs, headers, query and body payloads,
code, expressions, and credential references stay out of model context regardless
of their names or apparent contents. Repair context can include a fixed health
state, a drift flag, and an anonymous label for the last node in the failed
execution when one can be mapped. The operator's `request` and `criteria` are
sent as written.

`sourceReview`, when present, contains `{nodes: [{node, fields}], workflow}`.
Its labels are in source order and its field categories contain no source values.
It identifies omitted configuration for local review; a passing isolated test
only describes the replacement draft. If the brief is insufficient to author
the requested behavior, Studio directs the operator to the native n8n editor or
to a new brief with a non-sensitive description.

`workflow` is the body for the native n8n API: `{name,nodes,connections,settings}`.
Pass only that field to the publication API. The other fields describe the plan
and must be retained and included in the caller's revision fingerprint. A draft
check is `{criterion, case, node, field, expected, item, output, invocation?}`.
`invocation`, when provided, is the zero-based index (0–49) in the checked
node's native execution order for that case. `output` and `item` are relative
to that invocation. An omitted index requires exactly one recorded invocation.
The test returns the same assertion with `actual` (if present), `passed`, and a
`diagnostic` if the invocation is missing or ambiguous. Neither test execution
IDs nor test run data refer to a production n8n workflow.
`instanceId` is the full Docker container ID for the first fixture execution (or
for native validation if no fixture can run). `cases` include the distinct
container IDs for their executions, native execution IDs, HTTP receipts, and
whether all checked invocations could be selected (`invocationsMatched`).
Older passing evidence is sufficient for single-invocation paths. A draft
checking a node at or downstream of converging edges, or naming an explicit
invocation, needs a passing invocation-aware retest before publication.
An HTTP fixture's `request: { body, query }` expects exactly one call with
that body and query. Use `requests: [{ body, query }, ...]` for an exact
sequence in arrival order for that node, or `requests: []` to assert no
calls. There is a 40-request capture limit per case; incomplete or rejected
captures fail the case. With neither field (or legacy `request: null`), the
fixture expects exactly one write or zero or one GET, HEAD, or OPTIONS; this
does not assert the body or query. Pagination is outside the fixture runtime.
For a changing response, replace `status` and `response` with
`responses: [{status, response}, ...]`, one reply for each declared `requests`
entry. The fixture consumes the replies in arrival order; an extra request
fails the case. `httpOrder: [nodeName, ...]` asserts the arrival order across
nodes and requires exact expectations for every HTTP node.
The HTTP fixture preserves the query embedded in a static HTTP(S) URL and
lets the native node apply its separately configured query parameters. The
full query is checked, but HTTP receipts set `queryRedacted: true` and omit
the observed query when the original URL included one. Keep secrets out of
URLs and fixture values. Expression-driven or unsupported URLs cannot
produce passing HTTP fixture evidence.
Passing evidence older than the exact matcher cannot authorize a new
publication of an HTTP draft. Version 1 evidence remains usable only for
HTTP nodes with supported static URLs and no embedded query.
`boundaries` explicitly identifies trigger substitutions, fixture HTTP nodes,
simulated integration nodes, unbound credential requirements (`credentialSetup`
node names), and nodes whose behavior cannot be tested here. These fields
describe evidence limitations and never attest that a production service was
checked. Studio publication of a credential-dependent definition requires
[native binding and exact-version approval](../author/CONTRACT.md#credential-readiness).

### Bounded native polling

Author a separate HTTP Request node for each polling attempt in a directed,
acyclic graph. A Wait must be on a branch from a two-way If immediately after
an HTTP response and lead directly to the next GET. A graph containing a Wait
allows one edge per output and one incoming edge per non-trigger node. The
graph's separate attempts are the poll budget: route pending to the next
attempt, stop on complete or terminal failure, and emit exhaustion if the last
attempt is still pending.

Studio executes Wait v1.1 with explicit literal parameters
`{resume:"timeInterval",amount:1,unit:"seconds"}`. Allow 1–5 integer seconds per
node and at most 10 seconds of authored Wait across the graph. The tests run
those exact intervals inside the disposable n8n process. Each polling case has
one trigger item, at most one exact request per HTTP node (`requests: []` for
unreached nodes), and `httpOrder`. Include completion after multiple pending replies,
terminal failure, and exhaustion with assertions on the corresponding native
outputs. Each Wait must run in at least one case. `boundaries.waits` lists the
reviewed node and seconds; each case lists observed `waits` with `{node,
seconds, invocation, elapsedMs}` from runtime data and `waitsMatched` for
the observed intervals.

Absolute time, dynamic intervals, form and webhook resume modes, and durable
long waits are outside Studio's test gate. The
[native ingress verifier](NATIVE-INGRESS.md) exercises durable signed callbacks
under a separate contract; its evidence cannot authorize Studio publication.

The author service owns persistence, request state, target checks, approvals,
publication and rollback. Studio uses no live write credentials and creates no
author-side workflow IDs to clean up; it launches a fresh container for its work.
Always use this test function for a Studio draft (never hand its workflow to a
shared n8n engine for a dry run). Publication must remain blocked if these
tests have not passed for the exact reviewed revision.
