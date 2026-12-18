# @mico/ai-providers

[English](README.md) · [渐进架构设计](../../docs/harness-architecture.zh-CN.md) · [交互式架构浏览器](../../docs/diagrams/harness-explorer.html)

`@mico/ai-providers` 是 Mico [渐进式 Harness 架构](../../docs/harness-architecture.zh-CN.md)的 Level-0 Provider 基底。它将不同模型提供商的 HTTP/SSE 协议归一化为 AI SDK `UIMessageChunk` 流，将可见推理过程保留为一等流片段，并为工具定义、工具调用与结果回传提供统一传输契约。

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

- `openai-responses` — OpenAI Responses API
- `openai-compatible` — 兼容 Chat Completions 协议的端点
- `anthropic-compatible` — 兼容 Anthropic Messages 协议的端点
- `ollama` — Ollama 原生 `/api/chat` API

所有适配器在 `ChatProvider` 上暴露只读的 `provider` 与 `modelId` 元数据（Anthropic 另暴露 `isAdaptiveThinking()`），均输出 `reasoning-start`、`reasoning-delta`、`reasoning-end` 与文本分片，并在 `provider-finish` 中上报归一化的 `ProviderUsage` 计数（上游协议提供时包含 `inputTokens`、`cachedInputTokens`、`cacheWriteTokens`、`outputTokens`、`reasoningTokens` 与 `totalTokens`）。各适配器（包括在顶层或 `prompt_tokens_details` 上报 `cache_creation_input_tokens` / `cache_write_tokens` 的 OpenAI-compatible 网关）统一采用“非缓存输入 token”口径：`inputTokens` 不重复包含缓存命中与缓存写入部分，使得这些字段存在时满足 `inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens === totalTokens`。

消息历史由调用方应用持有，Provider 专属的重放数据保存在 `providerMetadata` 与 `replay` 字段中：

- Anthropic 将推理签名与 `redacted_thinking` 数据块保留在 reasoning 分片上，并自动合并连续的 `user` 角色消息（包括紧随 `tool_result` 的 steering 或提醒文本），避免严格的 Bedrock/Vertex 网关拒绝相邻 `user` 回合，并确保滚动缓存断点锚定在不同回合上。
- OpenAI Responses 同时支持 `previous_response_id` 续接与无状态加密推理重放：只要未使用 `previous_response_id` 且 `thinkingEffort !== 'none'`，就会请求 `include: ['reasoning.encrypted_content']`（经 `reasoningEncryptedContent` 独立协商），按 `output_index` 完整保留单次响应中的多个加密推理项，并在 `'default'`、`'auto'` 与显式思考档位下自动重放。
- OpenAI-compatible 适配器在同 Provider 的工具调用多轮交互间保留 `reasoning_content`，并在单个增量分片上对镜像的网关推理别名字段（`reasoning_content`、`reasoning`、`reasoning_text`）去重，取首个非空字段，既不丢弃推理也不重复输出。

## 跨 Provider 重放与 Prompt Caching

![跨 Provider 重放清洗、预算降压与 Prompt Caching 数据流](../../docs/diagrams/harness/03-replay-dataflow.zh-CN.svg)

`createChatProvider` 在适配器序列化请求前统一通过 `transformMessages` 规整历史，且绝不原地修改调用方传入的数组或对象：

- 因中断或崩溃遗留的孤儿 `tool-call` 分片会自动补齐合成错误 `tool-result`，没有对应前置待决调用的孤儿 `tool-result` 分片也会被清理，避免上游 API 拒绝损坏的调用/结果配对。
- 跨 Provider 或跨模型重放历史时，自动剥离异构推理块与续接锚点。
- 当目标协议对工具调用 ID 有字符集或长度限制时，确定性清洗 ID 并保持调用与结果一一对齐。

在 `provider.stream()` 中传入 `cacheRetention`（`'none' | 'short' | 'long'`）、`sessionId` 以及可选 `toolChoice`（`'auto' | 'none'`）即可启用 Prompt Caching 并在综合/压缩步完整保留工具声明：Anthropic 会在 `tools[last]`、`system` 以及最近两轮有效 user/tool-result 处附加最多 4 个 `cache_control` 断点（`'long'` 模式下附加 `ttl: '1h'`）；OpenAI 协议通过带哈希后缀的 `clampPromptCacheKey` 传递不超过 64 个 Unicode 码位的 `prompt_cache_key`（超出 64 码位时以 `_<hash>` 保留唯一性，Responses 在 `'long'` 模式下另附 `prompt_cache_retention: '24h'`）；`ollama` 因 `/api/chat` 不支持原生 `tool_choice: 'none'`，在 `toolChoice === 'none'` 时省略 `tools`。Anthropic、OpenAI Responses 与 OpenAI-compatible 在 `sessionId` 存在且未禁用缓存时均会无冲突附带 `x-session-id` 会话亲和头。包根同时导出纯缓存保活决策与可重放性守卫（`evaluateCacheWarming`、`getCacheWarmingDelayMs`、`isCacheWarmingReplayable`）。`provider.stream()` 还支持按请求覆盖 `maxTokens` 与 `temperature`，并在 Anthropic、OpenAI Responses 与 OpenAI-compatible 开启推理/思考模式时自动省略 `temperature`。

LM Studio 可在应用中通过其 OpenAI 兼容服务端点配置为自定义 `openai-compatible` Provider。

## Base URL 规范

对于 OpenAI-compatible、OpenAI Responses 与 Anthropic-compatible，`baseUrl` 表示 API 根地址：末尾的版本段（如 `/v1`、`/v2`、`/v3`）会被保留，并在其下追加协议端点；未带版本段的根地址会自动回退补齐惯例的 `/v1`；直接传入完整协议端点地址也不会重复拼接。

Ollama 使用原生 `/api/...` 路径，绝不附加 `/v1` 回退。所有适配器都会保留已配置的网关路径前缀（例如 `https://gateway.example/ollama`）。

## 模型发现

在创建聊天 Provider 之前，可使用 `discoverModels` 读取配置端点暴露的模型列表。它会返回归一化的 `{ modelId, displayName }` 数组，跳过格式异常项、修剪标识符空白，并保留每个模型 ID 的首次出现。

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

`discoverModels` 会将 `signal` 透传给底层 `fetch`（包含 Anthropic 遇到 401 后的单次 Bearer 重试），在重试或报错时取消未读响应体，并通过 `safeProviderFetch` 归一化网络与超时错误——调用方主动取消仍保持为 abort，而网络 TypeError 与超时会转换为安全的 `ProviderError`（`kind: 'transport'`）。

需要鉴权的端点请提供 `apiKey`。模型发现遵循各 Provider 原生的模型列表端点与认证方式：

| Provider | 模型列表端点 | 认证方式 |
| --- | --- | --- |
| `ollama` | `/api/tags` | 无 |
| `openai-responses` | `/v1/models` | Bearer token |
| `openai-compatible` | `/v1/models` | 可选 Bearer token |
| `anthropic-compatible` | `/v1/models` | `x-api-key` 与 `anthropic-version`；收到 401 后使用 Bearer 重试一次 |

## 工具传输

调用方使用名称、描述与 JSON 输入 schema 定义任意工具，再将其传入 `provider.stream()`。受支持的适配器会将工具定义、已完成调用及调用结果历史翻译为原生协议，同时以 AI SDK `tool-input-*` 分片形式输出。

本包不注册也不执行工具，不做应用层 schema 校验、不做审批决策，也不持有工具结果；这些职责全部归属调用方。

### 请求业务工具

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

只有 `tool-input-available` 是可执行的工具分片。切勿执行 `tool-input-delta`——其输入参数尚未完整。

### 重放工具调用与结果

在发起下一轮模型请求前，先将已完成的工具调用及其结果写入历史，两条记录必须携带相同的原始 `toolCallId`。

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

### 请求本地文件工具

同一传输契约同样适用于本地工具，但调用方必须自行实施文件系统策略。例如定义带路径参数的 `read` 工具，先验证目标路径处于受批准的工作区内，越界时返回 `isError: true` 的 `tool-result`；绝不要仅因模型发起了请求就暴露文件系统访问权限。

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

| Provider | 工具定义、调用与重放 |
| --- | --- |
| `openai-responses` | 支持 |
| `openai-compatible` | 支持 |
| `anthropic-compatible` | 支持 |
| `ollama` | 支持 |

只有在抵达 Provider 原生完成边界并成功解析 JSON 后，调用才会作为可执行的 `tool-input-available` 分片发出。在退化为 `tool-input-error` 之前，组装器会先运行保守的字符串修复（`repairJsonString`）处理 JSON 字符串中未转义的控制字符与非法反斜杠转义；格式损坏或非对象的完整参数会发出 `tool-input-error`。OpenAI Responses（`response.incomplete` 且原因为 `max_output_tokens`）与 OpenAI-compatible（`finish_reason: 'length'`）在工具调用中途触及原生输出上限时都会干净收尾：放弃未完成的部分工具调用（绝不输出可执行调用）并产生 `'length'` 的 `provider-finish`；当 Responses 放弃了部分工具调用时，会剥离 `continuation`（`responseId`），避免下一轮将 `previous_response_id` 续接到未应答调用上（仅在未放弃工具调用时保留 `continuation`）。若在没有原生长度上限信号的情况下流提前中断且仍有未完成调用，则仍以 `ProviderError`（`kind: 'incomplete_stream'`）失败。调用方应在继续对话前妥善处理这些结果。

OpenAI Responses、OpenAI-compatible 与 Anthropic-compatible 适配器暴露统一的五档思考偏好（`none`、`low`、`medium`、`high`、`xhigh`），并乐观映射至各自的原生请求字段（Anthropic 自适应思考还会通过 `output_config.effort` 映射档位）。当端点对细粒度可选协议特性（`toolChoiceNone`、`cacheControlTtl`、`cacheControl`、`promptCacheRetention`、`promptCacheKey`、`reasoningEncryptedContent`、`streamOptions`）或思考参数返回 `400`/`422`（排除显式上下文超限错误）时，`request-negotiator` 会**优先执行单特性隔离试探**——确保拒绝 `cacheControlTtl` 或 `promptCacheRetention` 等细粒度特性不会连带关闭基础 `cacheControl` 或 `promptCacheKey`——仅在单特性隔离不足时才回退至累积剥离。针对 Anthropic 自适应思考，`'xhigh'` 会先试探自适应降档至 `'high'`，再回退到预算模式思考。所有特性拒绝、档位降级、自适应转预算回退或不支持档位均**仅在某次重试返回 `2xx` 成功后**才提交固化到 Provider 实例上，避免无关的 `400`/`422` 报错、`tool_choice` 不兼容或自适应思考回退在后续会话中永久污染 Prompt Caching。

## Provider 错误分类与完成边界

从包根导出的 `ProviderError` 携带安全的 `message` 与错误类别 `kind`：`http`、`rate_limit`、`quota`、`context_overflow`、`transport`、`incomplete_stream` 或 `provider`。HTTP 错误会保留 `status` 以及合法的 `Retry-After` 元数据（`retryAfterMs` 与 Unix 毫秒 `retryAt`）；HTTP `429` 响应会结合错误码与保守的账单/额度文案区分不可重试的 `quota` 耗尽与可重试的 `rate_limit` 限流，流内 SSE 错误若携带 `overloaded_error`、`rate_limit_error` 或 `rate_limit_exceeded` 同样归类为可重试的 `rate_limit`。原始响应载荷与上游错误消息/cause 永远不会被保留。上下文超限（`context_overflow`）要求明确的已识别错误码或保守的上下文超限文本匹配，仅靠 `400`/`413` 状态码不足以判定；显式上下文超限错误不会触发思考参数协商。错误响应体最多检视 1 秒且不超过 16 KiB，未读连接会被及时取消而不阻塞分类。调用方取消会立刻中止检视且绝不发起降级重试。

流只有在抵达原生完成信号后才算成功：Chat Completions 需要非空的 `finish_reason`（仅 `[DONE]` 不足够），Anthropic 需要 `message_stop`，Responses 需要 `response.completed` 或 `response.incomplete`，Ollama 需要 `done: true`。原生输出上限保留为 `provider-finish` 的 `length` 信号；失败响应或提前 EOF 会直接抛错，绝不伪造成功结束。调用方主动取消仍保持为 abort，而 `fetch` 网络 TypeError 与超时会转化为安全的 `transport` 失败。

## Provider 连通性测试

使用 `testChatProvider` 验证已配置的模型能否跑通一次最小请求。它会完整消费响应流，并返回可直接展示在 Provider 设置界面中的耗时与吞吐指标。该函数仅验证连通性与流完整性，不评估回答质量。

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

`durationMs` 始终存在；`timeToFirstTokenMs`、`outputTokens` 与 `tokensPerSecond` 为可选字段，仅当流式响应提供了可靠的 token 用量时才会上报。Ollama 使用原生性能统计；OpenAI Responses、OpenAI-compatible 与 Anthropic-compatible 使用流中上报的用量计数，测试辅助函数按首个生成 token 到结束的时长推导吞吐率。OpenAI-compatible 测试请求会携带标准的 `stream_options.include_usage`；不返回用量的端点同样可以测试通过，只是仅返回耗时指标。

请传入与应用一致的 Provider 依赖（包括 `fetch` 与 `createId`）；单元测试还可以额外传入 `now` 获取确定性计时。

## 确定性 Faux Provider

面向离线 Agent 循环、Mini Harness 与集成测试，可使用 `createFauxChatProvider` 搭配 `fauxResponse`、`fauxText`、`fauxThinking`、`fauxToolCall`、`fauxInvalidToolCall` 与 `fauxError`：

```ts
import {
  createFauxChatProvider,
  fauxResponse,
  fauxText,
  fauxToolCall
} from '@mico/ai-providers'

const provider = createFauxChatProvider({
  simulatePromptCache: true,
  responses: [
    fauxResponse([fauxToolCall('Read', { file_path: 'README.md' })]),
    fauxResponse([fauxText('Done.')])
  ]
})
```

Faux Provider 输出符合规范的 `UIMessageChunk` 流，在每个分片前与分片间检查 `AbortSignal`，将请求快照记录到 `provider.getState().requests`，并可按 `sessionId` 模拟前缀缓存命中。启用 `simulatePromptCache: true` 时，其遵循与真实适配器完全一致的非缓存 `inputTokens` 记账规则（`inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens === totalTokens`），使缓存用量断言在 Faux 与真实 Provider 间完全一致。

在仓库根目录运行包级检查：

```bash
pnpm --filter @mico/ai-providers test
pnpm --filter @mico/ai-providers typecheck
```

## 测试目录规范

所有测试放在 `src/__tests__/` 下，并按所测源码边界分组：Provider 协议测试放入 `adapters/`，流解析与分片发射测试放入 `streaming/`，重放与调用 ID 测试放入 `replay/`，传输与协商测试放入 `transport/`，顶层模块测试归属对应模块。不要在包测试根目录堆放无归属的扁平测试文件。
