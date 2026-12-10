# Model endpoints for unattended workflows

Run n8n on an always-on host and call each approved inference endpoint with its own n8n credential. Hosting n8n and the Hub in one cloud and calling a model service in another already spans clouds. A single n8n scheduler and durable worker ledger preserve the run and recovery history.

## OmniRoute and hosting

- [OmniRoute](https://github.com/cheaper-inference/OmniRoute) is an MIT-licensed, self-hosted model gateway. The old diegosouzapw/OmniRoute URL redirects there. The latest public release observed December 10, 2026 was [v3.8.55](https://github.com/cheaper-inference/OmniRoute/releases/tag/v3.8.55). The release/v3.8.56 branch is in development. The project publishes a security support policy and community support channels. [Branch status](https://github.com/cheaper-inference/OmniRoute/issues/22195) · [Security policy](https://github.com/cheaper-inference/OmniRoute/security)
- The gateway runs on your compute and reaches upstream accounts. The project's 11.8B headline is a historical catalog row sum that includes ended offers. The recurring estimate counts each quota pool once. Available models, entitlements and quotas still depend on each account. OpenAI offers separately activated credits to eligible ChatGPT plans. Claude API billing is separate from Claude subscriptions. [Free-tier accounting](https://github.com/cheaper-inference/OmniRoute/blob/release/v3.8.56/docs/reference/FREE_TIERS.md#how-we-count) · [OpenAI API credits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits) · [Claude billing](https://support.claude.com/en/articles/9876003-why-is-claude-api-usage-billed-separately-from-my-paid-claude-plan)
- A gateway receives prompts and stores upstream credentials. OmniRoute documents AES-256-GCM for stored credentials when STORAGE_ENCRYPTION_KEY is configured and plaintext storage otherwise. Its Radar catalog fetch is opt-in. Upstream services still receive forwarded requests, and local retention and telemetry need separate review. Review the advisories and pin a supported artifact. Approve each potential fallback provider and its cost and data boundary before routing traffic there. [Upstream security policy](https://github.com/cheaper-inference/OmniRoute/security/policy) · [Radar](https://github.com/cheaper-inference/OmniRoute#omniroute-radar) · [Monitoring](https://github.com/cheaper-inference/OmniRoute/blob/release/v3.8.56/docs/ops/MONITORING_GUIDE.md)

Cloud compute has separate limits. Google Cloud lists eligible e2-micro hours in selected US regions, with separate disk and egress allowances. Oracle Always Free compute is home-region-bound and may be reclaimed when idle. AWS's new-account Free plan ends after six months or when credits run out, whichever comes first. Check backups, resource limits, egress and restart behavior before relying on a free host for unattended work. [Google Cloud Free Tier](https://docs.cloud.google.com/free/docs/free-cloud-features) · [Oracle Always Free](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) · [AWS Free Tier](https://aws.amazon.com/free/)

## Reproduce the endpoint check

Run `node checks/model-endpoints.mjs` with the pinned n8n image cached and a local Docker socket. It imports an inactive manual workflow with native HTTP Request nodes, two separate Header Auth credentials and synthetic responses on container loopback.

| Request | Authentication and body | Text readback |
| --- | --- | --- |
| OpenAI-compatible `POST /v1/chat/completions` | Bearer authorization, `model` and `messages` | `choices[0].message.content` |
| Anthropic-style `POST /v1/messages` | `x-api-key` and `anthropic-version`, `model`, `max_tokens` and `messages` | `content[0].text` for the fixture's single text block |

The native execution returned `openai-compatible-ready` and `anthropic-compatible-ready`. A 429 stopped before the second service and was recorded once. Using the chat credential for Messages returned 401. For a real endpoint, distinguish temporary rate limits from quota and spend errors. Retry temporary errors only within a bounded budget. An n8n stop can prevent downstream work. Already accepted inference may continue and incur cost. [n8n HTTP Request](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.httprequest/) · [OpenAI Chat Completions](https://platform.openai.com/docs/api-reference/chat/create) · [OpenAI rate limits](https://developers.openai.com/api/docs/guides/rate-limits) · [Claude Messages](https://platform.claude.com/docs/en/api/messages/create) · [Claude rate limits](https://platform.claude.com/docs/en/api/rate-limits)

The check establishes the two wire contracts. Live model access, streaming, upstream cancellation, OmniRoute behavior and cloud uptime need separate verification.

## Local inference on a Mac

The [inactive Ollama example](../engine/examples/local-ollama.json) uses a manual trigger, a text field, and a native HTTP Request node. With Docker Desktop, the node calls the host's Ollama server at `host.docker.internal:11434`. Import it from file in n8n, edit **Example input**, and execute manually. The example uses `qwen3:0.6b` (523 MB). It takes no provider API key. Choose a larger or different model only after evaluating the task and available memory.

On pinned n8n 2.49.8, the local model returned quantities 12 and 7 for synthetic messages containing “12 packages” and “seven packages.” This verifies the local runtime, structured response, and those two inputs. Other tasks need their own test set. A cloud n8n instance needs a model endpoint reachable from that host. Keep the private Mac model service on the local network. [Ollama model](https://ollama.com/library/qwen3:0.6b) · [Structured outputs](https://docs.ollama.com/capabilities/structured-outputs)
