# @mico/ai-providers

[English](README.md) · [Provider 协议细节](../../docs/architecture/provider-protocols.zh-CN.md) · [分层架构](../../docs/architecture/layered-harness.zh-CN.md) · [交互式架构浏览器](../../docs/diagrams/harness-explorer.html)

Mico 渐进式 Harness 的 Level-0 Provider 基底。将 HTTP/SSE 协议归一化为 AI SDK `UIMessageChunk` 流，将推理保留为一等分片，并统一工具定义、调用与结果传输。

打开 [Provider 架构图](../../docs/diagrams/mico-ai-providers.zh-CN.html)与 [Chat Completions 流图](../../docs/diagrams/mico-provider-stream.zh-CN.html)（[SVG](../../docs/diagrams/mico-provider-stream.zh-CN.svg)）。完整工具传输 JSON 示例、发现解析与测试范例见 [provider-protocols.zh-CN.md](../../docs/architecture/provider-protocols.zh-CN.md)。

![模型发现与对话共用注册表，每次请求通过单一适配器向 agent-core 输出归一化流片段。](../../docs/diagrams/mico-ai-providers.zh-CN.svg)

## 快速开始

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

## 支持的 Provider

| Provider | 协议 | 模型发现端点 | 发现认证方式 |
| --- | --- | --- | --- |
| `openai-responses` | OpenAI Responses API | `/v1/models` | Bearer token |
| `openai-compatible` | Chat Completions（含 LM Studio） | `/v1/models` | 可选 Bearer token |
| `anthropic-compatible` | Anthropic Messages | `/v1/models` | `x-api-key` + `anthropic-version`；401 后 Bearer 重试一次 |
| `ollama` | 原生 `/api/chat` | `/api/tags` | 无 |

适配器暴露只读 `provider`/`modelId`（Anthropic 另暴露 `isAdaptiveThinking()`），输出 `reasoning-*`/`text-*` 分片，并在 `provider-finish` 上报归一化 `ProviderUsage`，其中 `inputTokens` 统计**非缓存**输入（字段存在时满足 `inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens === totalTokens`）。

- **参数与 Base URL**：通过 `parameters.maxTokens`、`parameters.temperature` 配置模型默认值（流选项优先；OpenAI/Anthropic 思考模式自动省略 `temperature`），Ollama 另支持 `parameters.contextWindow`（`options.num_ctx`）。OpenAI/Anthropic 保留末尾 `/vN` 或补 `/v1`；Ollama 走 `/api/...` 不加 `/v1`；均保留网关路径前缀。
- **模型发现**：`discoverModels({ provider, baseUrl, apiKey, signal })` 返回修剪去重后的 `{ modelId, displayName }`，透传 `signal`、取消未读响应体，并经 `safeProviderFetch` 将网络/超时映射为 `ProviderError`（`kind: 'transport'`）。

## 跨 Provider 重放、缓存与请求协商

![跨 Provider 重放清洗、预算降压与 Prompt Caching 数据流](../../docs/diagrams/harness/03-replay-dataflow.zh-CN.svg)

- **重放规整**：`createChatProvider` 每次流请求依据 [`provider-registry.ts`](src/provider-registry.ts) 运行一次 [`transformMessages`](src/replay/transform-messages.ts)，不修改输入：为孤儿 `tool-call` 补齐合成错误结果，剥离无配对孤儿 `tool-result`，跨 Provider/模型时剥离异构推理块与续接锚点，确定性清洗调用 ID。Anthropic 保留签名/`redacted_thinking` 并合并相邻 `user`；OpenAI Responses 支持 `previous_response_id` 与按 `output_index` 键控的无状态 `include: ['reasoning.encrypted_content']`；OpenAI-compatible 保留同 Provider `reasoning_content` 并对镜像别名（`reasoning_content`/`reasoning`/`reasoning_text`）去重。
- **Prompt Caching**：传入 `cacheRetention`（`'none' | 'short' | 'long'`）、`sessionId`、`toolChoice`（`'auto' | 'none'`）。Anthropic 附加 <= 4 个 `cache_control` 断点（`'long'` 附 `ttl: '1h'`）；OpenAI 传递 64 码位哈希 `clampPromptCacheKey`（Responses `'long'` 附 `prompt_cache_retention: '24h'`）；Ollama 在 `toolChoice === 'none'` 时省略 `tools`。非 Ollama 启用缓存时附带无冲突 `x-session-id`。包根导出 `evaluateCacheWarming`、`getCacheWarmingDelayMs`、`isCacheWarmingReplayable`。
- **工具传输与协商**：仅 `tool-input-available` 可执行（勿执行 `tool-input-delta`）。[`tool-calls.ts`](src/streaming/tool-calls.ts) 在 `tool-input-error` 前修复未转义控制字符/非法转义；原生长度上限干净放弃部分调用（Responses 剥离 `continuation`），提前 EOF 抛 `incomplete_stream`。在 `anthropic-compatible` 上，`thinkingEffort: 'none'` 显式发送 `thinking: { type: 'disabled' }`（仍允许显式 `temperature`；`'default'`/`'auto'`/`undefined` 省略 `thinking`）。遇到 `400`/`422`（排除 `context_overflow`），[`request-negotiator.ts`](src/transport/request-negotiator.ts) 优先执行**单特性隔离试探**（`toolChoiceNone`、`cacheControlTtl`、`cacheControl`、`promptCacheRetention`、`promptCacheKey`、`reasoningEncryptedContent`、`streamOptions`、`thinkingDisabled`）再回退累积剥离——使网关拒绝 `thinkingDisabled` 时不连带禁用 `cacheControl`——Anthropic 自适应 `'xhigh'` 先降 `'high'` 再回退预算模式，降级**仅在重试返回 `2xx` 后**固化。

## 错误分类、完成边界与测试

- **`ProviderError` 与完成边界**：7 种类别（`http`、`rate_limit`、`quota`、`context_overflow`、`transport`、`incomplete_stream`、`provider`），保留 `status`/`retryAfterMs`/`retryAt`，区分 429 `quota` 与可重试 `rate_limit`（含流内 `overloaded_error`），错误体检视限时 1s / 16 KiB 且不保留原始载荷。必须收到原生完成信号（`finish_reason` 而非仅 `[DONE]`、`message_stop`、`response.completed`/`incomplete`、`done: true`）——由无环 [`createChatProvider`](src/create-provider.ts) 工厂实施（包内模块绝不导入 `src/index.ts`）。
- **连通性与 Faux**：`testChatProvider` 验证完成并返回 `durationMs`（+ 可选 TTFT、`outputTokens`、`tokensPerSecond`）。`createFauxChatProvider`（`fauxResponse`、`fauxText`、`fauxThinking`、`fauxToolCall`、`fauxInvalidToolCall`、`fauxError`、`simulatePromptCache`）输出离线流并保持一致的非缓存 `inputTokens` 记账口径。

## 验证与测试布局

执行 `pnpm --filter @mico/ai-providers test` 与 `pnpm --filter @mico/ai-providers typecheck`。测试位于 `src/__tests__/` 下并镜像源码目录（`adapters/`、`replay/`、`transport/`、`streaming/` 与根目录）。
