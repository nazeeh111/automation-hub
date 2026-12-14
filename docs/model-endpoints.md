# Model endpoints for unattended workflows

Run n8n on an always-on host and call each approved inference endpoint with its own n8n credential. Hosting n8n and the Hub in one cloud and calling a model service in another already spans clouds. A single n8n scheduler and durable worker ledger preserve the run and recovery history.

## Choose the native AI path

| Job | Use in n8n | Verify before activation |
| --- | --- | --- |
| Known steps with one classification, extraction or summary | A workflow with a model node or native HTTP Request and a workflow credential | Run examples with independent expected results. Include missing, contradictory and out-of-range inputs. Send uncertain results to review before a consequential write. |
| A conversation that chooses its next tool | A native n8n Agent with a model, instructions and only the tools needed | Preview the draft and inspect its tool choices. Require human review on sensitive tool calls. Check the intended recipient and data before approving an effect. |
| An external client creating or editing workflows | Instance MCP for native access, or a scoped [Hub author](../hub/author/PROVIDERS.md) for isolated drafts and reviewed publication | Discover the client's tools and grants, exercise the actual workflow credential separately, and check the destination. |

On a disposable n8n 2.50.9 instance, native MCP created an agent draft. Validation identified missing instructions, model and credential; archival succeeded. Discovery of agent tools alone gives no assurance of model access. For regression testing, n8n supports a dataset of examples with expected results. Keep outputs and approvals tied to the specific model, prompt and workflow revision. [Native agents](https://docs.n8n.io/build/build-and-manage-agents/) · [n8n AI skills](https://github.com/n8n-io/skills/tree/main/skills/n8n-ai-nodes-official) · [Evaluations](https://docs.n8n.io/advanced-ai/evaluations/overview/) · [Tool-call review](https://docs.n8n.io/advanced-ai/human-in-the-loop-tools/)

A direct endpoint is sufficient for a single model. If you deliberately use a routing service such as OmniRoute, configure credential encryption, approve each fallback's data destination and cost, and exercise failover before enabling unattended requests. [OmniRoute security](https://github.com/cheaper-inference/OmniRoute/security/policy) · [Deployment and recovery](../cloud/README.md)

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

**Check package count** returns the source text, the model’s proposed count, a verified `quantity`, `reviewRequired` and a reason. The final quantity is an integer only when the proposal agrees with a complete receipt sentence in a supported form. Examples include “The warehouse received 12 packages,” “On shelf 14 there are seven packages,” and “Dock 8 reported zero packages.” The check accepts counts written as digits from 0 through 9999 or in English from zero through twelve. Other phrasing, missing counts, conflicting evidence and invalid proposals yield `quantity: null` and `reviewRequired: true`. For a downstream action, branch on `reviewRequired === false` and use the verified quantity. An explicit zero is valid.

In one 21-note synthetic evaluation on n8n 2.50.9, the model proposed the expected count on 14 notes. For example, it reported zero for a missing count and eight for a receipt of ten packages followed by a return of two. The final check confirmed eight counts, all correct, and held thirteen for review. Six of the held proposals were correct but used wording outside the supported forms. These cases illustrate the cost of a narrow grammar. Evaluate other inputs separately. For a fixed-format source, the same receipt grammar can extract the count directly.

A cloud n8n instance needs a model endpoint reachable from that host. Keep the private Mac model service on the local network. [Ollama model](https://ollama.com/library/qwen3:0.6b) · [Structured outputs](https://docs.ollama.com/capabilities/structured-outputs)
