# Contributing

Explain which user action changes and what will establish that it worked. Link the relevant [integration contract](docs/architecture.md). Run the relevant [verification checks](docs/verification.md) against disposable data. UI changes should include a screenshot of the running build with empty or clearly identified synthetic data.

Keep provider execution success distinct from externally verified outcomes. Changes to native controls need regression coverage for stale inputs, duplicate delivery, interruption and reconciliation. Never run verification against personal accounts or production workflows.

Before pushing, check the staged changes and Git author metadata. Use a [GitHub no-reply address](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address) if you want to keep your email private. Keep service settings, real workflow exports, session files and infrastructure details outside the repository.
