# Automation Hub

Use the configured n8n instance as the authority for triggers, scheduling, workflow versions and execution status. See [engine setup](engine/README.md). Discover actual tools, schemas and scopes before presenting a provider control. Keep current, published and executed versions distinct.

For agent-authored changes, use the dedicated project workspace and pinned `using-n8n-skills-official` entrypoint installed by `node engine/bootstrap-clients.mjs`. An isolated test does not authorize publication. Keep Studio, runtime workers and reporting credentials separate. Review the [authoring contract](hub/author/CONTRACT.md) and [worker contract](hub/workers/CONTRACT.md) when those paths change.

Use the public services under `hub/` or supported n8n operations. Do not write directly into a running database. Get the operator's approval for the exact native action; reconcile uncertain receipts before retrying. A preview or missing run record never proves an external effect. Never publish live workflow bodies, credential files, account screenshots, or unredacted service logs.

Test with a fresh private `HUB_DATA_DIR`, `HUB_PORT=0`, explicit fixtures and independently named Docker containers/volumes. Never reuse a person's existing n8n or a live Hub for an automated rehearsal. The macOS installer and backup/restore have their own documented entry points. Check `npm run build`, relevant checks under `checks/`, and the rendered production UI before changing a claim in the README.
