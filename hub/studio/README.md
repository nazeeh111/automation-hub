# Studio: author and test n8n workflows

Studio turns an automation request and its acceptance criteria into a native n8n
graph. Open **Studio** from the Hub workflow sidebar. **Build and test** can
continue after the window closes; reopen the request there for the draft, test
evidence, and approval. Studio uses the installed
Codex CLI for the proposal and the official Workflow SDK bundled with the
project's pinned n8n image for compilation and validation. It supplies Codex
with the installed SDK reference and versioned node definitions, then validates
the generated parameters against the installed schemas. The draft is usable
native n8n JSON, rather than a separate execution language.

## Set up

1. Start the local Docker engine and install the image pinned in
   `engine/compose.yaml`. Studio requires the pinned image to be available
   locally; authoring does not download an image.
2. Install Codex CLI on the Hub host and sign in under the account that runs
   the Hub. If the GUI launch environment cannot find `codex`, set
   `HUB_AUTHOR_CODEX_BIN` to its absolute path in the Hub's private service
   environment.
3. To revise an existing workflow, propose a repair, or publish, configure the
   separate n8n publication connection using the
   [Authoring API setup](../author/CONTRACT.md#host-configuration). Studio does
   not pass its URL, API key, profile, credentials, or database to Codex or the
   fixture engine.

A new request without an existing workflow target can build and test after
steps 1 and 2. To publish that local draft after setting up the connection,
choose **Bind and retest for publication**, then review and approve the new
target-bound revision.

Codex receives your request and criteria as written. Keep real credentials and
private payloads out of requests and fixture examples.
Studio invokes a fresh read-only Codex session with shell, web, browser, app,
and MCP tools disabled. It uses the same underlying n8n SDK and generated
schemas that native n8n authoring tools use, without an MCP write session.

## Revising an existing workflow

Studio sends a limited source summary to Codex: anonymous node labels,
installed types and versions, main-flow connections, and a small allowlist of
literal settings such as HTTP methods and authentication modes. Provider URLs,
headers, credential references, code, expressions, and arbitrary payloads
stay out of the model input. Repair context can include a health state and an
anonymous source node label, but no execution IDs or payloads.

Use **Review workflow changes** for the private diff. When configuration was
withheld, the draft identifies affected nodes by source order. A passing
isolated test does not establish that the replacement preserved withheld
behavior. Inspect the original in the native n8n editor when Studio lacks enough
information; use a non-sensitive description or synthetic example if you want
another draft. Creating or testing a draft leaves the original unchanged.

## Example request

> Create a webhook shipping quote workflow. The POST body has `postalCode`
> and `subtotal`. POST `{"postalCode": ...}` to my supplied shipping API URL.
> It returns JSON `{"shipping": number}`. Return `total` as `subtotal +
> shipping` using the last node. Provide two fixtures and verify the outgoing
> request JSON.

Example acceptance criteria:

- A subtotal of `17` and a quote of `3` for postal code `10001` give `20`.
- A subtotal of `35` and a quote of `11` for postal code `SW1A` give `46`.

Studio saves the original URL in the draft graph. The native HTTP Request
node calls a per-case fixture service over loopback inside the disposable
container. The request receipt shows the emitted JSON; the native Edit Fields
expression computes the total from the fixture response and the trigger item.

For a browser or worker flow, specify the actual service contract: base URL,
method, request/response shape, and which worker is installed. A draft can use
native HTTP Request nodes for that contract. For a Hub worker, use the
documented runtime endpoints in [the worker contract](../workers/CONTRACT.md).
Use fixtures for each step's response and assert the workflow's treatment of
statuses such as `waiting_input` and `completed`. The fixture does not contact
the Hub worker or run a live browser. For a supported credential-dependent
draft, stage it inactive from Studio, select the credential in n8n, then
verify and approve the exact saved version in Studio. See
[credential readiness](../author/CONTRACT.md#credential-readiness) for supported
types and held drafts. Credentials do not belong in authoring requests.

## Read the test evidence

- Each fixture case runs against a fresh n8n database, under the image's
  unprivileged runtime account. It has no Docker or host mounts, no published
  ports, and no network interface other than its own loopback.
- The engine validates all node parameters before execution. Manual, Schedule,
  Webhook, and Form triggers can be replaced by fixture input. Schedule timing,
  webhook delivery, and interactive form behavior are outside this test.
- The test can run data transforms, filters, and connected branch/merge
  graphs natively. HTTP fixtures execute the HTTP Request node with local
  routing, no auth/headers, bounded response time, and no redirects. A test
  can assert emitted JSON and query data. It does not validate live URL
  construction, negotiated headers, pagination, or authentication.
- A small allowlist of connector types may be replaced with case-specific
  JSON stubs. Assertions point to downstream native output, not simulated
  connector output. Other installed nodes may be drafted, but Studio will
  report a test boundary and prevent a passing result if they would run.
- Read the fixture inputs, expected values, and any untested criteria with the
  native diff before approval. A passing test establishes the recorded
  fixture claims for the exact revision.

For asynchronous polling, give Studio the submit and status API contracts, the
pending, complete and terminal failure states, a short fixed interval, and a
maximum number of attempts. Studio authors a separate GET for each attempt.
Only a pending response goes through a native Wait to the next attempt; the last
attempt reports exhaustion if still pending. Ask for cases that check
pending/pending/complete, terminal failure and exhaustion. The test evidence
records the exact HTTP call order and the observed duration of each Wait.

Studio supports fixed in-process time intervals, up to 5 seconds per Wait and
10 seconds across the graph. For authenticated JSON and multipart ingress or a
durable native Wait callback, use the
[independent native ingress verifier](NATIVE-INGRESS.md) with its constrained
native workflow body. It does not satisfy Studio's publication gate.

## Run the proof

```sh
HUB_STUDIO_PROOF=1 node --test checks/studio.test.mjs
HUB_STUDIO_PROOF=1 node --test checks/studio-polling.test.mjs
```

The proof checks installed schema validation, separate native executions,
changing input and API output, a deliberately failing assertion, and zero
calls to the host service represented by the graph's original URL. It uses a
deterministic Codex response for reproducibility. To use the signed-in Codex
CLI to create the artifact as well, add `HUB_STUDIO_PROOF_CODEX=1`.
The polling proof uses the public Studio draft and test API, a deterministic
proposal, and the pinned n8n runtime. It verifies completion, early terminal
failure, exhaustion, short Wait duration, and rejection of wrong request order,
excess requests and unsupported Wait modes. Build the production UI and add
`HUB_STUDIO_PROOF_BROWSER=1` to also verify the rendered polling evidence.

Run `HUB_STUDIO_CONTEXT_PROOF=1 node --test checks/studio-source-context.test.mjs`
to check the exact prompt at a local deterministic model receiver. It uses
synthetic observed configuration, checks that private before-values remain in
the local diff, and uses the pinned n8n image for schema discovery and compilation.

References: [official Workflow SDK](https://github.com/n8n-io/n8n/tree/master/packages/%40n8n/workflow-sdk),
[native MCP authoring tools](https://docs.n8n.io/connect/connect-to-n8n-mcp-server/mcp-server-tools-reference/),
and [official n8n skills](https://github.com/n8n-io/skills).
