# @mico/ai-providers

[简体中文](README.zh-CN.md) · [Provider protocols](../../docs/architecture/provider-protocols.md) · [Interactive map](../../docs/diagrams/mico-ai-providers.html) · [Stream walkthrough](../../docs/diagrams/mico-provider-stream.html)

[The package root](src/index.ts) exposes `createChatProvider`, `discoverModels`, `testChatProvider`, and the pure wire-framing planners `resolveOpenAIResponsesChain` and `planAnthropicWireFraming`. The [testing subpath](src/faux-provider.ts) supplies scripted providers for offline tests. Adapters handle transport, replay and usage. The [model loop](../agent-core/README.md) owns step ordering and [`@mico/coding-agent`](../coding-agent/README.md) authorizes tools and manages sessions.

![Model discovery and chat protocols stay decoupled behind shared contracts and return protocol-independent data.](../../docs/diagrams/mico-ai-providers.svg)

## Quick start

```ts
import { createChatProvider } from '@mico/ai-providers'

const provider = createChatProvider({
  provider: 'ollama',
  baseUrl: 'http://localhost:11434',
  modelId: 'granite4.2:3b'
})

const stream = await provider.stream({
  messages: [{ role: 'user', parts: [{ type: 'text', text: 'Hello.' }] }]
})

for await (const chunk of stream) {
  if (chunk.type === 'text-delta') console.log(chunk.delta)
}
```

A stream yields owned [`ProviderStreamPart`](src/contracts/stream.ts) values (`ProviderStreamChunk` from `@mico/protocol` plus `provider-finish`) with zero Vercel `ai` SDK dependency. `thinkingEffort` and `signal` are optional on `provider.stream()`, and adapters expose `getProtocolCapabilities()` (for example, Anthropic reports `thinkingMode: 'adaptive' | 'budget'`). Handle `provider-finish` separately from UI chunks. A premature end throws `ProviderError('incomplete_stream')`. A native output limit is a finish with reason `length`. Never dispatch a partial `tool-input-delta`.

## Supported providers

| Provider | Chat endpoint | Model discovery | Adapter |
| --- | --- | --- | --- |
| `openai-responses` | `/v1/responses` | `/v1/models` | [Responses](src/protocols/openai-responses/adapter.ts) |
| `openai-compatible` | `/v1/chat/completions` | `/v1/models` | [Chat Completions](src/protocols/openai-compatible/adapter.ts) |
| `anthropic-compatible` | `/v1/messages` | `/v1/models` | [Messages](src/protocols/anthropic/adapter.ts) |
| `ollama` | `/api/chat` | `/api/tags` | [Ollama](src/protocols/ollama/adapter.ts) |

These paths assume an unversioned API root. [URL resolution](src/transport/url.ts) preserves gateway prefixes and terminal version segments. [Discovery](src/discovery/discover-models.ts) returns unique model IDs and display names plus available limits, capabilities and pricing.

## Where to change behavior

- [Contracts](src/contracts/) are Zod-free leaf definitions for [provider](src/contracts/provider.ts) (including optimistic thinking defaults), [stream](src/contracts/stream.ts), [messages](src/contracts/messages.ts), [discovery](src/contracts/discovery.ts), [errors](src/contracts/errors.ts), and [JSON helpers](src/contracts/json.ts). Imports in this directory stay local or come from `@mico/protocol`.
- [Chat registry](src/registry.ts) dispatches chat protocols to their endpoints, [call ID policies](src/replay/tool-call-ids.ts), and isolated adapters under [src/protocols/](src/protocols/). [Model discovery](src/discovery/discover-models.ts) and [response parsing](src/discovery/parse-models.ts) stay decoupled from chat adapters, streaming, replay, and negotiation. The [factory](src/create-provider.ts) merges per-model defaults with request overrides and calls [`transformMessages`](src/replay/transform-messages.ts) once per stream.
- [Reasoning selection](../protocol/src/reasoning/reasoning.ts) in `@mico/protocol` (`resolveThinkingSelection`, `applyReasoningCapabilityOverrides`, `snapReasoningLevel`) handles configured effort levels; callers import those runtime helpers directly from `@mico/protocol`. [Request negotiation](src/negotiation/request-negotiator.ts) (with [candidate planning](src/negotiation/candidate-planner.ts) and [rejection hints](src/negotiation/rejection-hints.ts), mirroring [ProviderNegotiation.tla](models/ProviderNegotiation.tla)) remembers fallback choices after a successful HTTP retry. See [model parameters](../../docs/architecture/provider-protocols.md#model-parameters) and [cache and replay rules](../../docs/architecture/provider-protocols.md#cross-provider-replay-and-prompt-caching).
- [Wire codec](src/streaming/wire-codec.ts), [chunk emitters](src/streaming/chunk-emitters.ts), [tagged thinking](src/streaming/tagged-thinking.ts), and [tool assembly](src/streaming/tool-calls.ts) normalize streamed parts and emit completed or invalid tool input (the caller still validates arguments and permissions). [Provider errors](src/contracts/errors.ts) and [HTTP error classification](src/transport/http-errors.ts) (with [retry timing](src/transport/retry-timing.ts)) separate throttling, quota exhaustion, and context limits.
- For a live connectivity check use [`testChatProvider`](src/probe.ts). It sends a request that may be billed. For [offline tests](../../docs/architecture/provider-protocols.md#deterministic-faux-provider), import `createFauxChatProvider` and `fauxResponse` from `@mico/ai-providers/testing` (re-exported by [faux-provider.ts](src/faux-provider.ts) over [src/faux/](src/faux/)).

## Verification

Run `pnpm --filter @mico/ai-providers test` and `pnpm --filter @mico/ai-providers typecheck`. Mirror source boundaries under [src/__tests__/](src/__tests__/).
