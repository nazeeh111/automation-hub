# Native Studio integration

`hub/studio/service.mjs` exports:

```js
await studioCapabilities()
// { configured, isolated: true, nodeTypes, engineVersion?, reason? }

await createStudioDraft({ directory, request, criteria, currentWorkflow, monitorEvidence })
// { summary, workflow, checks, untestedCriteria, cases, validation, boundaries }

await testStudioDraft(draft)
// { passed, executionId, instanceId, checks, cases, method, diagnostic }
```

`directory` is the caller's private authoring data directory for transient
files. `criteria` is the original ordered string array. Both other context
fields can be omitted. Errors carry `status`, `code`, and `message`.

`workflow` is the body for the native n8n API: `{name,nodes,connections,settings}`.
Pass only that field to the publication API. The other fields describe the plan
and must be retained and included in the caller's revision fingerprint. A draft
check is `{criterion, case, node, field, expected, item, output}`. The test
returns the same assertion with `actual` (if present) and `passed`. Neither
test execution IDs nor test run data refer to a production n8n workflow.
`instanceId` is the full Docker container ID for the first fixture execution (or
for native validation if no fixture can run). `cases` include the distinct
container IDs for their executions, native execution IDs, and HTTP receipts.
`boundaries` explicitly identifies trigger substitutions, fixture HTTP nodes,
simulated integration nodes, unbound credential requirements (`credentialSetup`
node names), and nodes whose behavior cannot be tested here. These fields
describe evidence limitations and never attest that a production service was
checked. A credential-dependent definition needs owner binding and separate
review in n8n before activation.

The author service owns persistence, request state, target checks, approvals,
publication and rollback. Studio uses no live write credentials and creates no
author-side workflow IDs to clean up; it launches a fresh container for its work.
Always use this test function for a Studio draft (never hand its workflow to a
shared n8n engine for a dry run). Publication must remain blocked if these
tests have not passed for the exact reviewed revision.
