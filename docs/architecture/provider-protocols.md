# Provider Protocols, Normalization, and Testing

[简体中文](provider-protocols.zh-CN.md) · [Architecture hub](README.md) · [Provider package](../../packages/ai-providers/README.md) · [ADR-004](../adr/004-provider-normalization.md) · [Layered harness](layered-harness.md) · [Interactive map](../diagrams/mico-ai-providers.html)

`@mico/ai-providers` is the transport layer of the [coding agent](layered-harness.md). It translates HTTP/SSE/NDJSON into [`ProviderStreamPart`](../../packages/ai-providers/src/contracts/stream.ts), a union of UI chunks and a `provider-finish` record. The finish carries the reason, optional continuation and optional usage. The model loop owns tool dispatch and policy remains with the host.

**Why did a visible tool call never run?** Follow the [argument stream](../diagrams/mico-provider-stream.html) from preview to a complete input. The [stream reader](../../packages/agent-core/src/loop/assistant-stream.ts) must accept the response before the [loop](../../packages/agent-core/src/loop/model-loop.ts) records the step. The [tool registry](tools-skills-mcp.md) then evaluates eligible operations. A missing finish marker and a denied operation belong to different stages.

![Model discovery and chat protocols stay decoupled behind shared contracts. Each chat request dispatches through the registry to one protocol adapter and returns normalized stream parts to agent core.](../diagrams/mico-ai-providers.svg)

Jump to [Supported providers](#supported-providers) · [Cross-provider replay and prompt caching](#cross-provider-replay-and-prompt-caching) · [Model parameters](#model-parameters) · [Base URLs](#base-urls) · [Model discovery](#model-discovery) · [Tool transport](#tool-transport) · [Provider failures and completion](#provider-failures-and-completion) · [Provider testing](#provider-testing) · [Deterministic faux provider](#deterministic-faux-provider)

## Supported providers

- `openai-responses` — OpenAI Responses API ([adapter](../../packages/ai-providers/src/protocols/openai-responses/adapter.ts))
- `openai-compatible` — Chat Completions-compatible endpoints ([adapter](../../packages/ai-providers/src/protocols/openai-compatible/adapter.ts))
- `anthropic-compatible` — Messages-compatible endpoints ([adapter](../../packages/ai-providers/src/protocols/anthropic/adapter.ts))
- `ollama` — Ollama native `/api/chat` API ([adapter](../../packages/ai-providers/src/protocols/ollama/adapter.ts))

All adapters expose read-only `provider` and `modelId` metadata and `getProtocolCapabilities()` on `ChatProvider` (for example, Anthropic reports `thinkingMode: 'adaptive' | 'budget'`, and OpenAI Responses reports `supportsStatefulContinuation: true`), emit `reasoning-start`, `reasoning-delta`, `reasoning-end`, and text chunks, and report normalized `ProviderUsage` counters on `provider-finish` (`inputTokens`, `cachedInputTokens`, `cacheWriteTokens`, `outputTokens`, `reasoningTokens`, and `totalTokens` when supplied by the upstream protocol). Across all adapters (including OpenAI-compatible gateways reporting `cache_creation_input_tokens` or `cache_write_tokens` at top level or under `prompt_tokens_details`), `inputTokens` counts non-cached input tokens so `inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens === totalTokens` whenever those counters are present.

The application owns message history. Provider-specific replay data is carried in `providerMetadata` and `replay`:

- **Anthropic** keeps reasoning signatures and `redacted_thinking` blocks on reasoning parts, and [merges consecutive `user`-role messages](../../packages/ai-providers/src/protocols/anthropic/wire-framing.ts) (including `tool_result` blocks followed by steering or reminder text) so strict Bedrock/Vertex gateways never reject adjacent user turns and rolling cache breakpoints anchor distinct turns.
- **OpenAI Responses** supports both [`previous_response_id` continuations](../../packages/ai-providers/src/protocols/openai-responses/continuation.ts) and stateless encrypted reasoning replay: whenever `previous_response_id` is absent and `thinkingEffort !== 'none'`, it requests `include: ['reasoning.encrypted_content']` (independently negotiated via `reasoningEncryptedContent`), preserves multiple encrypted reasoning items per response (keyed by `output_index`), and replays them across `'default'`, `'auto'`, and explicit thinking efforts.
- **OpenAI-compatible** adapters preserve same-provider `reasoning_content` across tool-calling turns and deduplicate mirrored gateway reasoning aliases (`reasoning_content`, `reasoning`, `reasoning_text`) by selecting the first non-empty alias per delta chunk so reasoning is neither dropped nor emitted twice.

## Cross-provider replay and prompt caching

`createChatProvider` applies [`transformMessages`](../../packages/ai-providers/src/replay/transform-messages.ts) once per stream, using the [chat registry descriptor](../../packages/ai-providers/src/registry.ts) for the target protocol's call ID rules. Adapters receive normalized history and leave caller inputs unchanged.

- Orphaned `tool-call` parts left by aborts or crashes are closed with synthetic error `tool-result` messages, and unmatched orphan `tool-result` parts without a pending prior call are stripped so upstream APIs never reject broken call/result pairs.
- Foreign reasoning blocks and continuation anchors are stripped when replaying history across providers or models.
- [Tool call IDs](../../packages/ai-providers/src/replay/tool-call-ids.ts) are sanitized deterministically when target protocols enforce character or length limits while keeping call/result pairs aligned.

Pass `cacheRetention` (`'none' | 'short' | 'long'`), `sessionId`, and optional `toolChoice` (`'auto' | 'none'`) in `provider.stream()` to opt into prompt caching while keeping tool declarations intact on synthesis/compaction steps:

- **Anthropic** attaches up to 4 `cache_control` breakpoints across `tools[last]`, `system`, and the last two eligible user/tool-result turns (`ttl: '1h'` for `'long'`).
- **OpenAI protocols** forward a 64-code-point hashed `clampPromptCacheKey` (preserving uniqueness with a `_<hash>` suffix when over 64 code points, plus `prompt_cache_retention: '24h'` for `'long'` on Responses).
- **`ollama`** omits `tools` when `toolChoice === 'none'` (since `/api/chat` has no native `tool_choice: 'none'`).
- **Session routing affinity**: Anthropic, OpenAI Responses, and OpenAI-compatible send a non-overriding `x-session-id` affinity header when `sessionId` is provided and `cacheRetention !== 'none'`.

## Model parameters

The [factory](../../packages/ai-providers/src/create-provider.ts) fills missing request fields from `configuration.parameters`. Explicit stream options take priority for sampling and output limits. [Additional headers](../../packages/ai-providers/src/transport/request-context.ts) merge case-insensitively. `extraBody` is a shallow merge applied after native fields. It can replace nested objects, while `model` and `stream: true` stay fixed.

| Protocol | Native parameter mapping |
| --- | --- |
| [Responses](../../packages/ai-providers/src/protocols/openai-responses/request.ts) | `maxTokens` becomes `max_output_tokens`. Active reasoning suppresses `temperature` and `top_p`. |
| [Chat Completions](../../packages/ai-providers/src/protocols/openai-compatible/request.ts) | `useMaxCompletionTokens` switches `max_tokens` to `max_completion_tokens`. Active reasoning suppresses `temperature` and `top_p`. Supports penalties, stop sequences and seed. |
| [Messages](../../packages/ai-providers/src/protocols/anthropic/request.ts) | Explicit `thinkingBudget` selects a token budget for an active effort. Thinking suppresses `temperature`, `top_p` and `top_k`. Otherwise `temperature` takes precedence over `top_p`. |
| [Ollama](../../packages/ai-providers/src/protocols/ollama/request.ts) | `contextWindow` and `maxTokens` map to `options.num_ctx` and `options.num_predict`. Sampling, penalties, seed and stop sequences also go in `options`. |

[`ThinkingSelection`](../../packages/protocol/src/reasoning/reasoning.ts) accepts `default`, `none`, `auto` and explicit efforts from `minimal` through `max`. Supported choices depend on the model. [Reasoning selection and overrides](../../packages/protocol/src/reasoning/reasoning.ts) in `@mico/protocol` normalize configured levels and snap an explicit effort to the nearest allowed level, preferring the higher level on ties (callers import helpers like `resolveThinkingSelection` and `applyReasoningCapabilityOverrides` directly from `@mico/protocol`). Setting `parameters.reasoningEnabled: false` returns no reasoning capabilities and sends the adapter `default`. Explicit `none` on Anthropic requests disabled thinking when supported.

LM Studio can be connected in the application as a custom `openai-compatible` provider using its OpenAI-compatible server endpoint.

## Base URLs

URL resolution is handled by [`transport/url.ts`](../../packages/ai-providers/src/transport/url.ts):

- For `openai-compatible`, `openai-responses`, and `anthropic-compatible` providers, `baseUrl` is an API root. A terminal version segment such as `/v1`, `/v2`, or `/v3` is preserved and the protocol endpoint is appended beneath it. An unversioned root receives the conventional `/v1` fallback. A fully specified protocol endpoint is also accepted without duplication.
- `ollama` uses its native `/api/...` endpoints and never receives a `/v1` fallback.
- All adapters preserve a configured gateway path prefix, such as `https://gateway.example/ollama`.

## Model discovery

[`discoverModels`](../../packages/ai-providers/src/discovery/discover-models.ts) is decoupled from the chat protocol adapters and registry. Its [model parser](../../packages/ai-providers/src/discovery/parse-models.ts) trims IDs, drops missing IDs, keeps the first occurrence of each one, and extracts optional `contextWindow`, `maxTokens`, `capabilities` and `pricing` from compatible model lists. Token prices are normalized per million tokens. Missing metadata stays absent.

```ts
import { discoverModels } from '@mico/ai-providers'

const controller = new AbortController()
const models = await discoverModels({
  provider: 'openai-compatible',
  baseUrl: 'http://localhost:1234/v1',
  signal: controller.signal
})

// [{ modelId: 'qwen3-8b', displayName: 'qwen3-8b' }]

for (const model of models) console.log(model.modelId, model.displayName)
```

`discoverModels` forwards `signal` to `fetch` (including across Anthropic's single 401 bearer retry), discards unread response bodies on retry or error, and routes requests through `safeProviderFetch` so caller cancellation remains an abort while network errors and timeouts become safe `ProviderError` (`kind: 'transport'`) failures.

Provide `apiKey` for endpoints that require authentication. Discovery uses the provider's native model-list API and auth convention:

| Provider | Model endpoint | Authentication |
| --- | --- | --- |
| `ollama` | `/api/tags` | Optional bearer token |
| `openai-responses` | `/v1/models` | Optional bearer token |
| `openai-compatible` | `/v1/models` | Optional bearer token |
| `anthropic-compatible` | `/v1/models` | `anthropic-version` and optional `x-api-key`. With a key, retry once with bearer authentication after 401. |

## Tool transport

[![When are streamed arguments complete?](../diagrams/mico-provider-stream.svg)](../diagrams/mico-provider-stream.html)

Callers define arbitrary tools with a name, description, and JSON input schema, then pass them to `provider.stream()`. Supported adapters translate tool definitions, completed calls, and call-result history to their native protocol while emitting AI SDK `tool-input-*` chunks.

The package does not register or execute tools, validate input against an application schema, make approval decisions, or own tool results. Those responsibilities belong to the caller.

### Request a business tool

```ts
import {
  createChatProvider,
  type ChatProviderTool
} from '@mico/ai-providers'

const provider = createChatProvider({
  provider: 'openai-compatible',
  baseUrl: 'https://api.example.com/v1',
  modelId: 'example-model'
})

const convertCurrency: ChatProviderTool = {
  name: 'convert_currency',
  description: 'Convert an amount from one ISO 4217 currency to another.',
  inputSchema: {
    type: 'object',
    properties: {
      amount: { type: 'number' },
      from: { type: 'string' },
      to: { type: 'string' }
    },
    required: ['amount', 'from', 'to'],
    additionalProperties: false
  }
}

const controller = new AbortController()
const stream = await provider.stream({
  messages: [
    {
      role: 'user',
      parts: [{ type: 'text', text: 'Convert 100 EUR to USD.' }]
    }
  ],
  tools: [convertCurrency],
  thinkingEffort: 'none',
  signal: controller.signal
})

for await (const chunk of stream) {
  if (chunk.type === 'tool-input-available') {
    // Validate, authorize, and execute this request in the calling application.
    console.log(chunk.toolName, chunk.toolCallId, chunk.input)
  }
}
```

`tool-input-available` is the only executable tool chunk. Do not execute a `tool-input-delta`: its input is intentionally incomplete.

### Replay a call and its result

Persist a completed call and its result before requesting the next model turn. The original `toolCallId` must appear in both records.

```ts
import type { ChatProviderMessage } from '@mico/ai-providers'

const toolHistory: ChatProviderMessage[] = [
  {
    role: 'assistant',
    parts: [
      {
        type: 'tool-call',
        toolCallId: 'call_currency_1',
        toolName: 'convert_currency',
        argumentsJson: '{"amount":100,"from":"EUR","to":"USD"}'
      }
    ]
  },
  {
    role: 'tool',
    parts: [
      {
        type: 'tool-result',
        toolCallId: 'call_currency_1',
        toolName: 'convert_currency',
        output: '{"amount":108.42,"currency":"USD"}',
        isError: false
      }
    ]
  }
]

const nextStream = await provider.stream({
  messages: [
    { role: 'user', parts: [{ type: 'text', text: 'Convert 100 EUR to USD.' }] },
    ...toolHistory
  ],
  tools: [convertCurrency],
  thinkingEffort: 'none',
  signal: controller.signal
})
```

### Request a local file tool

The transport contract also works for local tools, but the caller must enforce its own filesystem policy. For example, define `read` with a path argument, verify that the requested path is within an approved workspace, then return a `tool-result` with `isError: true` when it is not. Do not expose filesystem access merely because a model requested it.

```ts
import type { ChatProviderTool } from '@mico/ai-providers'

const readFile: ChatProviderTool = {
  name: 'read',
  description: 'Read an approved UTF-8 text file.',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false
  }
}
```

| Provider | Tool definitions, calls, and replay |
| --- | --- |
| `openai-responses` | Supported |
| `openai-compatible` | Supported |
| `anthropic-compatible` | Supported |
| `ollama` | Supported |

### Assembly, truncation, and single-feature negotiation

Calls are emitted as executable `tool-input-available` chunks only after the provider's native completion boundary and successful JSON parsing. Before emitting `tool-input-error`, the stream assembler ([`streaming/tool-calls.ts`](../../packages/ai-providers/src/streaming/tool-calls.ts)) applies conservative internal string repair for unescaped control characters and invalid backslash escapes inside JSON strings. Malformed or non-object completed arguments emit `tool-input-error`.

Both OpenAI Responses (`response.incomplete` with `max_output_tokens`) and OpenAI-compatible (`finish_reason: 'length'`) handle native output limits mid-tool-call cleanly by abandoning partial tool calls (never emitting them as executable calls) and emitting a `'length'` `provider-finish`; when Responses abandons partial tool calls, it strips `continuation` (`responseId`) so the next turn never chains `previous_response_id` onto unanswered calls (retaining `continuation` only when no tool calls were abandoned). Incomplete tool calls on premature streams without a native output-limit finish still fail the stream with `ProviderError` (`kind: 'incomplete_stream'`). Handle these outcomes before continuing the conversation.

On `400` or `422`, the [request negotiator](../../packages/ai-providers/src/negotiation/request-negotiator.ts) (backed by [`candidate-planner.ts`](../../packages/ai-providers/src/negotiation/candidate-planner.ts) and [`rejection-hints.ts`](../../packages/ai-providers/src/negotiation/rejection-hints.ts), mirroring [`ProviderNegotiation.tla`](../../packages/ai-providers/models/ProviderNegotiation.tla)) checks for explicit context overflow before trying a finite set of alternatives. An explicit rejection of disabled thinking on an Anthropic-compatible endpoint allows a bounded fallback from `none` to adaptive `low`, followed by a minimal thinking budget when supported. A generic rejection alone cannot enable thinking. For optional features such as `cacheControlTtl` and `promptCacheRetention`, the negotiator tries individual removals before cumulative removals. For Anthropic adaptive thinking at `max`, it can try `high` before switching to a token budget. Only a successful HTTP response commits negotiated changes to that provider instance. This happens before stream consumption and is separate from [model-step retries](../../packages/agent-core/src/retry/model-step-retry.ts).

## Provider failures and completion

`ProviderError` ([`contracts/errors.ts`](../../packages/ai-providers/src/contracts/errors.ts)), exported from the package root and populated by HTTP/transport classification in [`transport/http-errors.ts`](../../packages/ai-providers/src/transport/http-errors.ts) and [`transport/retry-timing.ts`](../../packages/ai-providers/src/transport/retry-timing.ts), carries a safe `message` and `kind`:

| `ProviderError.kind` | Meaning |
| --- | --- |
| `http` | Non-2xx HTTP rejection not classified as rate limit, quota, or context overflow. |
| `rate_limit` | Retryable throttling (`429` without billing/quota exhaustion, or in-stream SSE `overloaded_error`, `rate_limit_error`, `rate_limit_exceeded`). |
| `quota` | Terminal billing/credit/quota exhaustion on HTTP `429` (recognized error codes or conservative phrasing). |
| `context_overflow` | Explicit recognized context-limit error code or conservative context-limit message (`400`/`413` status alone is insufficient); never triggers thinking-parameter negotiation. |
| `transport` | Fetch network `TypeError` or timeout wrapped safely via `safeProviderFetch`. |
| `incomplete_stream` | Stream ended before native completion or abandoned partial tool calls without a native output-limit finish. |
| `provider` | Provider protocol failure that cannot complete the request. |

HTTP failures preserve `status` and valid `Retry-After` metadata as `retryAfterMs` and `retryAt` (Unix milliseconds). Raw provider payloads and upstream error messages/causes are never retained. Error bodies are inspected for at most one second and `16 KiB`; unread connections are cancelled without delaying classification. Caller cancellation interrupts inspection, remains an abort, and never triggers a fallback request.

A stream succeeds only after native completion:

- **Chat Completions (`openai-compatible`)**: requires a nonempty `finish_reason`; `[DONE]` alone is insufficient.
- **Anthropic (`anthropic-compatible`)**: requires `message_stop`.
- **OpenAI Responses (`openai-responses`)**: requires `response.completed` or `response.incomplete`.
- **Ollama (`ollama`)**: requires `done: true`.

Native output limits remain `provider-finish` length signals; a failed response or premature EOF throws instead of synthesizing a successful finish — enforced uniformly by the acyclic [`createChatProvider`](../../packages/ai-providers/src/create-provider.ts) factory (internal package modules never import the barrel [`src/index.ts`](../../packages/ai-providers/src/index.ts)).

## Provider testing

[`testChatProvider`](../../packages/ai-providers/src/probe.ts) sends a real request to the configured model and consumes the response to check connectivity and completion. The request can incur charges. The helper measures timing and does not grade the text.

```ts
import { testChatProvider } from '@mico/ai-providers'

const result = await testChatProvider(
  {
    provider: 'ollama',
    baseUrl: 'http://localhost:11434',
    modelId: 'llama3.2'
  },
  { fetch, createId: () => crypto.randomUUID() }
)

// {
//   durationMs: 5364,
//   timeToFirstTokenMs: 684,
//   outputTokens: 42,
//   tokensPerSecond: 9.0
// }

if (result.tokensPerSecond) console.log(`${result.tokensPerSecond} tokens/second`)
```

`durationMs` is always present. The helper can derive `timeToFirstTokenMs` from the first text or reasoning delta even without token usage. `outputTokens` and `tokensPerSecond` depend on provider metrics. When a native rate is absent, the helper can estimate it from reported output tokens and the time between the first token and completion.

Pass the same provider dependencies used by the application, including `fetch` and `createId`; tests may additionally supply `now` for deterministic timing.

## Deterministic faux provider

For offline loops and integration tests, import [`createFauxChatProvider`](../../packages/ai-providers/src/faux-provider.ts) and response builders from the [testing subpath](../../packages/ai-providers/package.json) (implemented under [`src/faux/`](../../packages/ai-providers/src/faux/)).

```ts
import {
  createFauxChatProvider,
  fauxResponse,
  fauxText,
  fauxToolCall
} from '@mico/ai-providers/testing'

const provider = createFauxChatProvider({
  simulatePromptCache: true,
  responses: [
    fauxResponse([fauxToolCall('Read', { file_path: 'README.md' })]),
    fauxResponse([fauxText('Done.')])
  ]
})
```

The faux provider emits spec-compliant `ProviderStreamPart` streams, checks `AbortSignal` before and between chunks, records request snapshots in `provider.getState().requests`, and optionally simulates prefix-cache hits per `sessionId`. When `simulatePromptCache: true` is enabled, it follows the exact same non-cached `inputTokens` accounting convention as real adapters (`inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens === totalTokens`), keeping cache-usage assertions identical across faux and real providers.

Run package checks from the repository root:

```bash
pnpm --filter @mico/ai-providers test
pnpm --filter @mico/ai-providers typecheck
```

Keep tests beneath `packages/ai-providers/src/__tests__/` mirroring the source layout: `protocols/` for wire protocols and framing, `negotiation/` for adaptive request fallback, `replay/` for history and tool-call ID rules, `transport/` for URLs, headers, and HTTP/transport errors, and `streaming/` for wire codecs, emitters, tagged thinking, and tool-call assembly. Top-level entry modules (`discovery.test.ts`, `faux-provider.test.ts`, `probe.test.ts`) live at the test root.
