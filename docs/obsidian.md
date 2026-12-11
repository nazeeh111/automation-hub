# Obsidian project notes

Automation Hub can open an approved owning note from a local Obsidian vault in **Connection settings → Obsidian**. The Hub reads the selected note on request, shows the source revision when present, and identifies the generation and time of the read. The reporting feed, remote worker host, authoring providers and workflow workers have no access to this connection. Captures use the private Stack+ writer from the actual native host session.

## Connect an existing vault

Use the vault path and owner from the host settings described by `stack+ knowledge guide`. Identify the owning note by its Markdown frontmatter and approve the exact path, stable note ID and scope. Put `obsidian-policy.json` in the existing private Hub data directory and set its mode to `0600`. These are example paths and values.

```json
{
  "version": 1,
  "vault": "/absolute/path/to/Vault",
  "owner": "Project owner",
  "projects": [{
    "note": "Projects/Example.md",
    "noteId": "example-project",
    "scope": "Example project",
    "label": "Example",
    "evidenceRoot": "/absolute/path/to/project"
  }]
}
```

Use a canonical vault path and an evidence directory separate from the vault. The Hub accepts explicit Markdown paths under `Projects/`, verifies the owner, ID, scope and generation on every read, and refuses symlinks. It does not follow note links or discover other vault contents. To revoke access, remove the project entry or remove the policy. Close any open note view. The Hub retains no note body on disk.

## Prepare and capture a sourced decision

Keep the source artifact and handoff files inside the approved project. Record material decisions, verified results and durable owner preferences with the relevant evidence and next open action. Routine activity, credentials, account data and workflow payloads belong outside the vault.

1. Read the approved note and capture its exact review values with `node hub/knowledge/handoff.mjs snapshot "$HUB_DATA_DIR" example-project`. Review the note and its supporting evidence.
2. Create a private `0600` input JSON file in the approved evidence directory. Set `expected_generation`, `expected_sha256` and `expected_policy_sha256` from the reviewed snapshot. Set `source` to the separate evidence file's absolute path, `source_sha256` to its exact SHA-256, `source_revision` to a meaningful revision or run ID, and `event_date` to the actual date in YYYY-MM-DD. Supply the complete revised Markdown `body` and a concise `reason` for the change.
3. Run the handoff command with a new candidate path. It checks the note and evidence again and publishes one private file. If a precondition fails, reread the owning note and merge the concurrent change before preparing another candidate.

   ```sh
   node hub/knowledge/handoff.mjs prepare "$HUB_DATA_DIR" example-project \
     /absolute/path/to/project/input.json /absolute/path/to/project/candidate.json
   ```

4. In a supported native session, use the event IDs attested by the host. For Codex, obtain them through `stack+ knowledge context`. For the canonical capture command and receipt, run `stack+ knowledge guide`. The writer rechecks the generation and hash under its lock, verifies the exact file evidence, and checkpoints the resulting note. Reopen the same project in the Hub or Obsidian after capture and verify its new generation and source. Use `--verify-obsidian` when the active vault is open and native readback is required.

If the active host cannot attest the session or the writer refuses the note state, keep the sourced handoff in the project. The Hub can read legacy `in-progress` notes. The [Stack+ compatibility update](https://github.com/nazeeh111/Stack-Plus/pull/32) accepts that state on an existing owning note under `Projects/`. The next successful capture normalizes it to `current` after checking the note’s identity, scope, generation and exact byte hash. Older writer versions need the update before they can save the handoff.

## Verify

Use `node --test checks/obsidian.test.mjs` for the role, scope and candidate checks. After `npm run build`, run `node checks/obsidian-browser.mjs` to inspect the same integration through Settings. Both use new temporary directories, and the browser test needs the project's Chromium installation.
