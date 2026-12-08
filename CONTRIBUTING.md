# Contributing

Explain which user action changes and what will establish that it worked. Link the relevant [integration contract](docs/architecture.md). Run the relevant [verification checks](docs/verification.md) against disposable data. UI changes should include a screenshot of the running build with empty or clearly identified synthetic data.

Keep provider execution success distinct from externally verified outcomes. Changes to publication, approvals and workers need regression coverage for stale inputs, duplicate delivery, interruption and reconciliation. Never run verification against personal accounts or production workflows.
