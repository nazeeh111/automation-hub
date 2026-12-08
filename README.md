# Automation Hub

A local-first macOS app for describing an automation, reviewing what Codex built, and following the work n8n actually ran.

| Workspace | What you can do |
| --- | --- |
| **Automations** | Inspect workflows and execution-specific graphs, review drafts and test evidence, and open the item that needs your input. Docker n8n owns the workflows and schedules. |
| **Calendar** | Plan local events and recurring series, import a calendar, inspect projected n8n triggers, and optionally connect a private Google calendar. |
| **Passwords** | Open your Bitwarden web vault, save item shortcuts and set up browser autofill. Sign-in, vault storage and unlocking stay with Bitwarden. |

## Open the app

On macOS, install **Node.js 24.14 or later** and the **Xcode Command Line Tools**. In this checkout:

```sh
bash mac/hub install
bash mac/hub open
```

The installed app is **Automation Hub Next** in `~/Applications`. Closing it leaves the service running. Your first workspace starts empty. Calendar and vault shortcuts work independently of n8n. [Native setup, updates and service controls →](mac/README.md)

For automations, start Docker Desktop and follow [Connect a clean n8n instance](engine/README.md). The engine guide separates observer, authoring, and runtime credentials and shows how to connect native n8n MCP to Codex or OpenCode. Review the diff and isolated execution before authorizing a publication. A workflow execution marked successful is not proof of an external effect; inspect the item result or destination receipt.

The app stores its own private state under `~/Library/Application Support/Automation Hub Next`. It does not import a previous installation, enroll a Google account, or populate example workflows on launch.

## Guides

- [Architecture and integration boundaries](docs/architecture.md)
- [Worker permissions, item progress and recovery](hub/workers/CONTRACT.md)
- [Private Google Calendar setup](hub/google/CONTRACT.md#local-setup)
- [Back up and verify a restore](maintenance/README.md)
- [Read the redacted event feed](docs/reporting.md)
- [Verification and screenshots](docs/verification.md)

The MIT license applies to the Hub. Docker n8n, Bitwarden, coding clients and optional services retain their respective licenses.
