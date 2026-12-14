# Verify native webhook ingress and a Wait callback

Workflow authors and testers can run this independent verification from the
repository root. It needs the pinned n8n image from `engine/compose.yaml` in a
local Docker daemon. It uses no Hub service, live n8n connection, or existing
credentials.

```sh
# Verify a fresh copy of the supplied native workflow.
node checks/native-ingress.mjs

# Generate a workflow body and verify that exact artifact.
node checks/native-ingress.mjs --template > native-ingress-fixture.json
node checks/native-ingress.mjs --workflow native-ingress-fixture.json
```

`--workflow` accepts the native `{name,nodes,connections,settings}` body
returned by `--template`. The verifier accepts revisions with different workflow
and node names, IDs, positions, node order, literal webhook slugs, or binary
field names. When renaming the JSON Webhook node, update its reference in
`requestMarker`. Keep the six-node topology, expressions, and fixture resource
placeholders from the template. The verifier checks the entire body before it
starts Docker. General exported/model-generated graphs, additional nodes and
expressions, dynamic paths, and real resource bindings are outside this
contract.

## Evidence

- A `POST` with a JSON marker reaches a native Webhook. The native response echoes
  the marker and identifies the waiting execution.
- A `POST` with a multipart text field and a 4 KiB binary file reaches a separate
  native Webhook. The execution records the field and filesystem binary
  metadata. Respond to Webhook returns the exact bytes, verified byte for byte.
  The fixture sets a 1 MiB multipart file limit; a file one byte larger is
  rejected. Wrong header credentials or methods start no executions.
- Two executions reach native Wait with distinct signed callbacks. The runner
  stops and replaces the container while retaining its own named state volume.
  Both executions remain waiting with their original IDs and inputs. The runner
  refuses callback URLs outside the exact internal origin, execution path and
  signature format, and follows no redirects.
- Wrong callback credentials, method and a missing native signature leave the
  target waiting and the terminal table empty. Two concurrent deliveries to the
  exact callback produce one accepted response; the other can return `409` or
  `500` on this engine. A later replay returns `409`. The accepted delivery
  resumes the original execution, the sibling stays waiting, and a native Data
  Table readback finds exactly one terminal row with the original request and
  accepted callback markers.

The receipt reports three canonical SHA-256 digests: the supplied body, the
submitted body with two disposable credential references and a disposable
table ID bound, and the captured execution graph with the pinned engine's
expanded defaults. The verifier compares both published readbacks and the
execution graphs against those digests. The workflow ID, version ID, container
IDs and execution IDs belong to the disposable runtime. The runner removes the
containers and volume on completion and does not emit callback URLs, keys, or
request bodies. The containers have no published ports and use Docker
`--network none`; the driver makes real HTTP calls inside their loopback.

This receipt verifies the supplied fixture revision. The Studio authoring
record and its publication gate use [Studio's own test evidence](CONTRACT.md).
