# @mico/ai-providers

[简体中文](README.zh-CN.md) · [Provider protocols](../../docs/architecture/provider-protocols.md) · [Interactive map](../../docs/diagrams/mico-ai-providers.html) · [Stream walkthrough](../../docs/diagrams/mico-provider-stream.html)

[The package root](src/index.ts) exposes `createChatProvider`, `discoverModels`, `testChatProvider`, and the pure wire-framing planners `resolveOpenAIResponsesChain` and `planAnthropicWireFraming`. The [testing subpath](src/faux-provider.ts) supplies scripted providers for offline tests. Adapters handle transport, replay and usage. The [model loop](../agent-core/README.md) owns step ordering and [`@mico/coding-agent`](../coding-agent/README.md) authorizes tools and manages sessions.

![Discovery and chat use the same registry and return protocol-independent data.](../../docs/diagrams/mico-ai-providers.svg)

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

A stream yields owned [`ProviderStreamPart`](src/provider/contracts.ts) values (`ProviderStreamChunk` from `@mico/protocol` plus `provider-finish`) with zero Vercel `ai` SDK dependency. `thinkingEffort` and `signal` are optional on `provider.stream()`, and adapters expose `getProtocolCapabilities()` and `resetNegotiation()`. Handle `provider-finish` separately from UI chunks. A premature end throws `ProviderError('incomplete_stream')`. A native output limit is a finish with reason `length`. Never dispatch a partial `tool-input-delta`.

## Supported providers

| Provider | Chat endpoint | Model discovery | Adapter |
| --- | --- | --- | --- |
| `openai-responses` | `/v1/responses` | `/v1/models` | [Responses](src/adapters/openai-responses.ts) |
| `openai-compatible` | `/v1/chat/completions` | `/v1/models` | [Chat Completions](src/adapters/openai-compatible.ts) |
| `anthropic-compatible` | `/v1/messages` | `/v1/models` | [Messages](src/adapters/anthropic-compatible.ts) |
| `ollama` | `/api/chat` | `/api/tags` | [Ollama](src/adapters/ollama.ts) |

These paths assume an unversioned API root. [URL resolution](src/transport/url.ts) preserves gateway prefixes and terminal version segments. [Discovery](src/discovery.ts) returns unique model IDs and display names plus available limits, capabilities and pricing.

## Where to change behavior

- [Provider contracts](src/provider/contracts.ts) define the request, stream and discovery types shared by adapters, transport, streaming and replay. Adapters and the request negotiator share [thinking defaults](src/provider/thinking-preferences.ts). Imports in this directory stay local or come from `@mico/protocol`.
- [Registry](src/provider-registry.ts) associates each endpoint, discovery plan, call ID policy and adapter. The [factory](src/create-provider.ts) merges per-model defaults with request overrides and calls [`transformMessages`](src/replay/transform-messages.ts) once per stream.
- [Reasoning selection](src/reasoning.ts) handles configured effort levels. [Request negotiation](src/transport/request-negotiator.ts) remembers fallback choices after a successful HTTP retry. See [model parameters](../../docs/architecture/provider-protocols.md#model-parameters) and [cache and replay rules](../../docs/architecture/provider-protocols.md#cross-provider-replay-and-prompt-caching).
- [Tool assembly](src/streaming/tool-calls.ts) emits completed or invalid input. The caller still validates arguments and permissions. [Provider errors](src/transport/provider-error.ts) separate throttling, quota exhaustion and context limits.
- For a live connectivity check use [`testChatProvider`](src/testing.ts). It sends a request that may be billed. For [offline tests](../../docs/architecture/provider-protocols.md#deterministic-faux-provider), import `createFauxChatProvider` and `fauxResponse` from `@mico/ai-providers/testing`.

## Verification

Run `pnpm --filter @mico/ai-providers test` and `pnpm --filter @mico/ai-providers typecheck`. Mirror source boundaries under [src/__tests__/](src/__tests__/).
