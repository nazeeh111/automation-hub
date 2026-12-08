# Security

Automation Hub is for a single logged-in user on a trusted Mac. Its HTTP service binds to IPv4 loopback. Do not expose it through a public reverse proxy. The UI and reporting feed use different credentials. Treat the application directory, provider credentials and backups as private.

Use an isolated fixture to report unexpected access or duplicate external effects. Include the revision, affected role, expected boundary and observed result. Do not attach real tokens, credentials, workflows or account screenshots. Use GitHub's private vulnerability reporting if enabled, or request a private contact route in an issue.
