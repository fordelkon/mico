# @mico/ai-providers

[简体中文](README.zh-CN.md) · [Provider protocols](../../docs/architecture/provider-protocols.md) · [Layered harness](../../docs/architecture/layered-harness.md) · [Interactive explorer](../../docs/diagrams/harness-explorer.html)

Level-0 provider substrate of Mico's progressive harness. Normalizes HTTP/SSE protocols into AI SDK `UIMessageChunk` streams, preserves reasoning as a first-class part, and unifies tool definitions, calls, and results.

Open [provider map](../../docs/diagrams/mico-ai-providers.html) and [Chat Completions stream](../../docs/diagrams/mico-provider-stream.html) ([SVG](../../docs/diagrams/mico-provider-stream.svg)). See [provider-protocols.md](../../docs/architecture/provider-protocols.md) for full tool-transport JSON walkthroughs, discovery parsing, and testing recipes.

![Model discovery and chat share a registry. Each request uses one adapter and returns normalized stream parts to agent core.](../../docs/diagrams/mico-ai-providers.svg)

## Quick start

```ts
import { createChatProvider } from '@mico/ai-providers'

const provider = createChatProvider({
  provider: 'ollama',
  baseUrl: 'http://localhost:11434',
  modelId: 'granite4.2:3b'
})

const controller = new AbortController()
const stream = await provider.stream({
  messages: [{ role: 'user', parts: [{ type: 'text', text: 'Hello.' }] }],
  thinkingEffort: 'none',
  signal: controller.signal
})

for await (const chunk of stream) {
  if (chunk.type === 'text-delta') console.log(chunk.delta)
}
```

## Supported providers

| Provider | Protocol | Discovery endpoint | Discovery auth |
| --- | --- | --- | --- |
| `openai-responses` | OpenAI Responses API | `/v1/models` | Bearer token |
| `openai-compatible` | Chat Completions (incl. LM Studio) | `/v1/models` | Optional bearer token |
| `anthropic-compatible` | Anthropic Messages | `/v1/models` | `x-api-key` + `anthropic-version`; 1× bearer retry on 401 |
| `ollama` | Native `/api/chat` | `/api/tags` | None |

Adapters expose read-only `provider`/`modelId` (Anthropic also exposes `isAdaptiveThinking()`), emit `reasoning-*`/`text-*` chunks, and report normalized `ProviderUsage` on `provider-finish` where `inputTokens` counts **non-cached** input tokens (`inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens === totalTokens` when present).

- **Parameters & Base URLs**: Per-model defaults use `parameters.maxTokens`, `parameters.temperature` (overridden by stream options; `temperature` omitted when thinking is active on OpenAI/Anthropic), and Ollama `parameters.contextWindow` (`options.num_ctx`). OpenAI/Anthropic keep terminal `/vN` or append `/v1`; Ollama uses `/api/...` with no `/v1` fallback; all preserve gateway path prefixes.
- **Discovery**: `discoverModels({ provider, baseUrl, apiKey, signal })` returns trimmed, deduplicated `{ modelId, displayName }`, forwards `signal`, drains unread bodies, and maps network/timeout failures via `safeProviderFetch` to `ProviderError` (`kind: 'transport'`).

## Replay, caching, and request negotiation

![Replay normalization, budgeting, and prompt caching data flow](../../docs/diagrams/harness/03-replay-dataflow.svg)

- **Replay normalization**: `createChatProvider` runs [`transformMessages`](src/replay/transform-messages.ts) once per stream via [`provider-registry.ts`](src/provider-registry.ts) without mutating inputs: closes orphaned `tool-call`s with synthetic error results, drops unmatched orphan `tool-result`s, strips foreign reasoning/continuation anchors across providers/models, and sanitizes call IDs deterministically. Anthropic keeps signatures/`redacted_thinking` and merges consecutive `user` turns; OpenAI Responses supports `previous_response_id` and stateless `include: ['reasoning.encrypted_content']` keyed by `output_index`; OpenAI-compatible keeps same-provider `reasoning_content` and deduplicates mirrored aliases (`reasoning_content`/`reasoning`/`reasoning_text`).
- **Prompt caching**: Pass `cacheRetention` (`'none' | 'short' | 'long'`), `sessionId`, and `toolChoice` (`'auto' | 'none'`). Anthropic attaches <= 4 `cache_control` breakpoints (`ttl: '1h'` on `'long'`); OpenAI sends 64-code-point hashed `clampPromptCacheKey` (plus `prompt_cache_retention: '24h'` on Responses `'long'`); Ollama omits `tools` when `toolChoice === 'none'`. Non-Ollama adapters send non-overriding `x-session-id` when caching is active. Root exports `evaluateCacheWarming`, `getCacheWarmingDelayMs`, and `isCacheWarmingReplayable`.
- **Tool transport & negotiation**: Only `tool-input-available` is executable (never `tool-input-delta`). [`tool-calls.ts`](src/streaming/tool-calls.ts) repairs unescaped control chars/bad escapes before `tool-input-error`; native mid-tool length limits abandon partial calls cleanly (stripping Responses `continuation`), while premature EOF throws `incomplete_stream`. On `anthropic-compatible`, `thinkingEffort: 'none'` explicitly sends `thinking: { type: 'disabled' }` (keeping `temperature` allowed; `'default'`/`'auto'`/`undefined` omit `thinking`). On `400`/`422` (excluding `context_overflow`), [`request-negotiator.ts`](src/transport/request-negotiator.ts) probes **single-feature isolation strips** (`toolChoiceNone`, `cacheControlTtl`, `cacheControl`, `promptCacheRetention`, `promptCacheKey`, `reasoningEncryptedContent`, `streamOptions`, `thinkingDisabled`) before cumulative fallback — so rejecting `thinkingDisabled` never disables `cacheControl` — downgrades Anthropic adaptive `'xhigh'` → `'high'` before budget mode, and commits rejections **only after a `2xx` retry succeeds**.

## Failures, completion, and testing

- **`ProviderError` & completion**: 7 kinds (`http`, `rate_limit`, `quota`, `context_overflow`, `transport`, `incomplete_stream`, `provider`), preserving `status`/`retryAfterMs`/`retryAt`, separating 429 `quota` from retryable `rate_limit` (incl. in-stream `overloaded_error`), capping error-body inspection at 1s / 16 KiB, never retaining raw payloads. Native completion signals are mandatory (`finish_reason` beyond `[DONE]`, `message_stop`, `response.completed`/`incomplete`, `done: true`) — enforced by the acyclic [`createChatProvider`](src/create-provider.ts) factory (internal modules never import `src/index.ts`).
- **Connectivity & faux**: `testChatProvider` verifies completion and returns `durationMs` (+ optional TTFT, `outputTokens`, `tokensPerSecond`). `createFauxChatProvider` (`fauxResponse`, `fauxText`, `fauxThinking`, `fauxToolCall`, `fauxInvalidToolCall`, `fauxError`, `simulatePromptCache`) emits offline streams with identical non-cached `inputTokens` accounting.

## Verification and test layout

Run `pnpm --filter @mico/ai-providers test` and `pnpm --filter @mico/ai-providers typecheck`. Mirror source boundaries under `src/__tests__/` (`adapters/`, `replay/`, `transport/`, `streaming/`, root).
