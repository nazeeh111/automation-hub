# Automation Hub

Use the installed n8n instance as the authority for triggers, scheduling, workflow versions and execution status. For n8n work, use the configured native MCP and load `using-n8n-skills-official` first when installed; see [engine setup](engine/README.md). Discover actual tools, schemas and scopes before authoring. Keep proposed, tested and published versions distinct.

Use the public services under `hub/` or supported n8n operations. Do not write directly into a running database. Get the operator's approval for the exact reviewed change; reconcile uncertain execution or publication receipts before retrying. Preserve completed items, eligibility checks and the identity of a blocked run. Never publish live workflow bodies, credential files, account screenshots, or unredacted service logs.

Test with a fresh private `HUB_DATA_DIR`, `HUB_PORT=0`, explicit fixtures and independently named Docker containers/volumes. Never reuse a person's existing n8n or a live Hub for an automated rehearsal. The macOS installer and backup/restore have their own documented entry points. Check `npm run build`, relevant checks under `checks/`, and the rendered production UI before changing a claim in the README.
