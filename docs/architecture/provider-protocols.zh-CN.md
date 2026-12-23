# Provider 协议、归一化与测试

[English](provider-protocols.md) · [架构总览](README.zh-CN.md) · [Provider 包文档](../../packages/ai-providers/README.zh-CN.md) · [ADR-004](../adr/004-provider-normalization.md) · [分层架构](layered-harness.zh-CN.md) · [交互式架构浏览器](../diagrams/harness-explorer.html)

`@mico/ai-providers` 是 Mico [渐进式 Harness 架构](layered-harness.zh-CN.md)的 Level-0 Provider 协议基底。它将对话 Provider 的 HTTP/SSE/NDJSON 协议归一化为 AI SDK `UIMessageChunk` 流，将可见推理保留为一等流分片，并为工具定义、调用与结果提供统一的传输契约。

打开 [Provider 架构图](../diagrams/mico-ai-providers.zh-CN.html)可对比模型发现与对话请求流程；查看 [Chat Completions 流图](../diagrams/mico-provider-stream.zh-CN.html)（[SVG](../diagrams/mico-provider-stream.zh-CN.svg)）可了解分片参数如何逐步组装为完整工具调用。

![模型发现与对话共用注册表。每次请求使用单一适配器，并向 agent-core 返回归一化流分片。](../diagrams/mico-ai-providers.zh-CN.svg)

快速跳转至 [支持的 Provider](#支持的-provider) · [跨 Provider 重放与 Prompt Caching](#跨-provider-重放与-prompt-caching) · [Base URL](#base-url) · [模型发现](#模型发现) · [工具传输](#工具传输) · [Provider 失败分类与完成边界](#provider-失败分类与完成边界) · [Provider 测试](#provider-测试) · [确定性仿真 Provider](#确定性仿真-provider)

## 支持的 Provider

- `openai-responses` — OpenAI Responses API
- `openai-compatible` — 兼容 Chat Completions 的端点
- `anthropic-compatible` — 兼容 Anthropic Messages 的端点
- `ollama` — Ollama 原生 `/api/chat` API

所有适配器均在 `ChatProvider` 上暴露只读的 `provider` 与 `modelId` 元数据（Anthropic 另暴露 `isAdaptiveThinking()`），输出 `reasoning-start`、`reasoning-delta`、`reasoning-end` 与文本分片，并在 `provider-finish` 上报告归一化的 `ProviderUsage` 计数器（当上游协议提供时，包含 `inputTokens`、`cachedInputTokens`、`cacheWriteTokens`、`outputTokens`、`reasoningTokens` 与 `totalTokens`）。在所有适配器中（包括在顶层或 `prompt_tokens_details` 下上报 `cache_creation_input_tokens` 或 `cache_write_tokens` 的 OpenAI-compatible 网关），`inputTokens` 均统计**非缓存**输入 Token，因此在这些计数器存在时始终满足 `inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens === totalTokens`。

消息历史由调用方应用持有。特定于 Provider 的重放数据通过 `providerMetadata` 与 `replay` 字段承载：

- **Anthropic** 在推理分片上保留推理签名与 `redacted_thinking` 块，并合并连续的 `user` 角色消息（包括紧跟纠偏或提醒文本的 `tool_result` 块），确保严格的 Bedrock/Vertex 网关不会拒绝相邻的用户回合，且滚动缓存断点能够锚定在相互独立的回合上。
- **OpenAI Responses** 同时支持 `previous_response_id` 有状态续接与无状态加密推理重放：每当缺少 `previous_response_id` 且 `thinkingEffort !== 'none'` 时，请求会自动附带 `include: ['reasoning.encrypted_content']`（通过 `reasoningEncryptedContent` 独立协商），在单次响应中按 `output_index` 键控保留多个加密推理项，并在 `'default'`、`'auto'` 以及显式思考等级之间正确重放。
- **OpenAI-compatible** 适配器在跨工具调用回合中保留同 Provider 的 `reasoning_content`，并通过在每个增量分片中选取首个非空别名，对网关镜像的推理别名字段（`reasoning_content`、`reasoning`、`reasoning_text`）去重，确保推理内容既不会丢失也不会重复发射。

## 跨 Provider 重放与 Prompt Caching

![跨 Provider 重放规整、预算控制与 Prompt Caching 数据流](../diagrams/harness/03-replay-dataflow.zh-CN.svg)

`createChatProvider` 在每次流请求时依据目标协议的调用 ID 规则（定义于 [Provider 注册表描述符](../../packages/ai-providers/src/provider-registry.ts)）运行一次 [`transformMessages`](../../packages/ai-providers/src/replay/transform-messages.ts)。适配器接收规整后的历史记录，且不修改调用方传入的原始输入。

- 由中止或崩溃遗留的孤儿 `tool-call` 分片会通过合成的错误 `tool-result` 消息闭合；缺少前置待决调用的无配对孤儿 `tool-result` 分片则会被剥离，避免上游 API 拒绝残缺的调用/结果配对。
- 跨 Provider 或跨模型重放历史时，异构推理块与续接锚点会被剥离。
- 当目标协议对字符集或长度施加限制时，工具调用 ID 会被确定性地清洗，同时保持调用/结果配对一致。

在 `provider.stream()` 中传入 `cacheRetention`（`'none' | 'short' | 'long'`）、`sessionId` 与可选的 `toolChoice`（`'auto' | 'none'`），即可启用 Prompt Caching，同时在汇总/压缩步骤中保持工具声明完整不变：

- **Anthropic** 在 `tools[last]`、`system` 与最近两个符合条件的 user/tool-result 回合上附加最多 4 个 `cache_control` 断点（`'long'` 模式附带 `ttl: '1h'`）。
- **OpenAI 协议** 转发经 64 码位哈希截断的 `clampPromptCacheKey`（超过 64 码位时通过 `_<hash>` 后缀保留唯一性；Responses API 在 `'long'` 模式下另附带 `prompt_cache_retention: '24h'`）。
- **`ollama`** 在 `toolChoice === 'none'` 时省略 `tools` 字段（因为 `/api/chat` 没有原生的 `tool_choice: 'none'`）。
- **会话路由亲和性**：当提供 `sessionId` 且 `cacheRetention !== 'none'` 时，Anthropic、OpenAI Responses 与 OpenAI-compatible 适配器会发送不覆盖自定义值的 `x-session-id` 亲和性请求头。

纯缓存预热经济学与可重放性守卫（`evaluateCacheWarming`、`getCacheWarmingDelayMs`、`isCacheWarmingReplayable`）位于 [`cache-warming.ts`](../../packages/ai-providers/src/cache-warming.ts)，并从包根导出。

`provider.stream()` 还接受可选的逐请求 `maxTokens` 与 `temperature` 覆盖值；只要 Anthropic、OpenAI Responses 或 OpenAI-compatible 端点处于推理/思考模式，适配器就会自动省略 `temperature`。可在 Provider 配置中通过 `parameters.maxTokens` 与 `parameters.temperature` 设置模型级默认值（显式流选项优先）。Ollama 还支持通过 `parameters.contextWindow` 传入 `options.num_ctx`。

在应用中可将 LM Studio 作为自定义 `openai-compatible` Provider 接入，直接填写其 OpenAI 兼容服务端点即可。

## Base URL

URL 解析由 [`transport/url.ts`](../../packages/ai-providers/src/transport/url.ts) 负责：

- 对于 `openai-compatible`、`openai-responses` 与 `anthropic-compatible` Provider，`baseUrl` 表示 API 根路径。末尾的版本段（如 `/v1`、`/v2` 或 `/v3`）会被保留，并在其后拼接协议端点；不带版本号的根路径会自动补全惯例的 `/v1` 回退；已包含完整协议端点路径的 URL 也会被直接接受且不会重复拼接。
- `ollama` 使用原生 `/api/...` 端点，绝不会追加 `/v1` 回退。
- 所有适配器都会保留已配置的网关路径前缀，例如 `https://gateway.example/ollama`。

## 模型发现

在创建对话 Provider 之前，可使用 [`discoverModels`](../../packages/ai-providers/src/discovery.ts) 读取已配置端点暴露的模型列表。它返回归一化的 `{ modelId, displayName }` 条目，跳过格式异常项、修剪标识符首尾空白，并保留每个模型 ID 首次出现的条目。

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

`discoverModels` 会将 `signal` 透传给 `fetch`（包括 Anthropic 收到 401 后的单次 Bearer 重试），在重试或出错时丢弃未读响应体，并通过 `safeProviderFetch` 发起请求——使调用方取消保持为 abort，而网络错误与超时转换为安全的 `ProviderError`（`kind: 'transport'`）失败。

对需要鉴权的端点请提供 `apiKey`。模型发现遵循各 Provider 的原生模型列表接口与认证约定：

| Provider | 模型发现端点 | 认证方式 |
| --- | --- | --- |
| `ollama` | `/api/tags` | 无 |
| `openai-responses` | `/v1/models` | Bearer token |
| `openai-compatible` | `/v1/models` | 可选 Bearer token |
| `anthropic-compatible` | `/v1/models` | `x-api-key` 与 `anthropic-version`；收到 401 后以 Bearer 认证重试一次 |

## 工具传输

调用方使用名称、描述与 JSON 输入 Schema 定义任意工具，再传入 `provider.stream()`。受支持的适配器会将工具定义、已完成调用与调用结果历史转换为各自原生协议格式，同时向上输出 AI SDK `tool-input-*` 流分片。

本包不负责注册或执行工具，不针对应用 Schema 校验入参，不作出审批决策，也不持有工具执行结果。这些职责均归属调用方。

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

`tool-input-available` 是唯一可执行的工具分片。切勿执行 `tool-input-delta`：它的输入是刻意不完整的。

### 重放工具调用与结果

在发起下一轮模型请求之前，应持久化已完成的工具调用及其执行结果。原始 `toolCallId` 必须在两条记录中保持一致。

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

同一套传输契约同样适用于本地工具，但调用方必须自行实施文件系统策略。例如定义带路径参数的 `read` 工具时，应先校验请求路径是否位于已批准的工作区内，若不合规则返回 `isError: true` 的 `tool-result`。绝不能仅因为模型发起了请求就暴露文件系统访问权限。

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

### 组装、截断与单特性协商

工具调用只有在到达 Provider 原生完成边界且 JSON 解析成功后，才会被发射为可执行的 `tool-input-available` 分片。在发射 `tool-input-error` 之前，流组装器（[`streaming/tool-calls.ts`](../../packages/ai-providers/src/streaming/tool-calls.ts)）会对 JSON 字符串内部的未转义控制字符与非法反斜杠转义应用保守的内部字符串修复；格式损坏或非对象类型的已完成参数则会发射 `tool-input-error`。

OpenAI Responses（带 `max_output_tokens` 的 `response.incomplete`）与 OpenAI-compatible（`finish_reason: 'length'`）都能干净地处理工具调用中途触发的原生输出长度上限：它们会直接放弃未完成的部分工具调用（绝不将其作为可执行调用发射），并发射 `'length'` 类型的 `provider-finish`；当 Responses 放弃部分工具调用时，还会剥离 `continuation`（`responseId`），确保下一回合不会把 `previous_response_id` 链接到未响应的工具调用上（仅在未放弃任何工具调用时保留 `continuation`）。若在没有原生输出长度上限完成信号的情况下发生流提前终止且残留不完整工具调用，流仍会以 `ProviderError`（`kind: 'incomplete_stream'`）失败。调用方应在继续对话前妥善处理这些结果。

OpenAI Responses、OpenAI-compatible 与 Anthropic-compatible 适配器暴露统一的五档思考偏好（`none`、`low`、`medium`、`high`、`xhigh`），并乐观地将偏好映射为各自的原生请求字段（Anthropic 自适应思考还会通过 `output_config.effort` 映射思考力度）。在 `anthropic-compatible`（[`anthropic-compatible.ts`](../../packages/ai-providers/src/adapters/anthropic-compatible.ts)）上，`thinkingEffort === 'none'` 会显式发送 `thinking: { type: 'disabled' }`，同时保持 `thinkingEnabled = false` 以继续允许显式 `temperature` 覆盖；`'default'`、`'auto'` 与 `undefined` 则继续省略 `thinking`。当端点以 `400` 或 `422` 响应拒绝某项可选协议特性（`toolChoiceNone`、`cacheControlTtl`、`cacheControl`、`promptCacheRetention`、`promptCacheKey`、`reasoningEncryptedContent`、`streamOptions`、`thinkingDisabled`）或思考参数时（显式上下文溢出错误除外），[`request-negotiator.ts`](../../packages/ai-providers/src/transport/request-negotiator.ts) 会**优先执行单特性隔离试探**——确保拒绝某项细粒度特性（例如 `cacheControlTtl`、`promptCacheRetention`，或不支持 `thinking.type: 'disabled'` 的 Anthropic 网关拒绝 `thinkingDisabled`）不会连带禁用基础的 `cacheControl` 或 `promptCacheKey`——之后再回退到累积式多特性剥离。对于 Anthropic 自适应思考，`'xhigh'` 会先试探自适应降级为 `'high'`，再回退到预算模式（budget-mode）思考。所有被拒绝的特性、降级的思考力度、自适应到预算模式的回退或不受支持的思考力度，都**仅在重试成功返回 `2xx` 后**才固化到 Provider 实例上。这避免了无关的 `400`/`422` 错误、`tool_choice` 不兼容、`thinkingDisabled` 拒绝或自适应思考回退在剩余会话中永久污染 Prompt Caching。

## Provider 失败分类与完成边界

从包根导出的 `ProviderError`（[`transport/provider-error.ts`](../../packages/ai-providers/src/transport/provider-error.ts)）携带安全的 `message` 与 `kind` 字段：

| `ProviderError.kind` | 含义 |
| --- | --- |
| `http` | 未归类为限流、配额耗尽或上下文溢出的非 2xx HTTP 拒绝。 |
| `rate_limit` | 可重试限流（不涉及计费/配额耗尽的 `429`，或流内 SSE 的 `overloaded_error`、`rate_limit_error`、`rate_limit_exceeded`）。 |
| `quota` | HTTP `429` 上的终结性计费/额度/配额耗尽（匹配已知错误码或保守措辞）。 |
| `context_overflow` | 显式识别的上下文长度上限错误码或保守上下文上限消息（仅凭 `400`/`413` 状态码不足以判定）；绝不触发思考参数协商。 |
| `transport` | 经由 `safeProviderFetch` 安全包装的 `fetch` 网络 `TypeError` 或超时。 |
| `incomplete_stream` | 流在到达原生完成边界前结束，或在缺少原生输出长度上限信号时放弃了部分工具调用。 |
| `provider` | 无法完成请求的 Provider 协议级失败。 |

HTTP 失败会保留 `status` 并将有效的 `Retry-After` 元数据解析为 `retryAfterMs` 与 `retryAt`（Unix 毫秒时间戳）。原始 Provider 响应载荷以及上游原始错误消息/原因绝不会被保留。错误响应体的检视上限为 1 秒与 `16 KiB`；未读连接会被立即取消而不会拖慢错误分类。调用方取消会中断检视、保持为 abort，且绝不会触发回退请求。

流只有在收到原生完成信号后才视为成功：

- **Chat Completions（`openai-compatible`）**：要求非空的 `finish_reason`；仅有 `[DONE]` 不足以视为完成。
- **Anthropic（`anthropic-compatible`）**：要求收到 `message_stop`。
- **OpenAI Responses（`openai-responses`）**：要求收到 `response.completed` 或 `response.incomplete`。
- **Ollama（`ollama`）**：要求收到 `done: true`。

原生输出长度上限仍以 `provider-finish` 的长度信号呈现；失败响应或提前 EOF 则直接抛出异常，而不会伪造成功完成——这一语义由无环的 [`createChatProvider`](../../packages/ai-providers/src/create-provider.ts) 工厂统一执行（包内模块绝不导入入口汇总文件 [`src/index.ts`](../../packages/ai-providers/src/index.ts)）。

## Provider 测试

使用 [`testChatProvider`](../../packages/ai-providers/src/testing.ts) 可验证已配置的模型能否完成最小化请求。它会消费完整响应流并返回可安全展示在 Provider 设置界面中的耗时指标。它仅验证连通性与流完整性，不评估模型回答质量。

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

`durationMs` 始终存在。`timeToFirstTokenMs`、`outputTokens` 与 `tokensPerSecond` 为可选字段：仅当 Provider 的流返回可靠 Token 用量时才能上报。Ollama 使用原生性能统计数据；OpenAI Responses、OpenAI-compatible 与 Anthropic-compatible Provider 则使用流式用量计数器，测试辅助函数从首个生成 Token 至完成时段推算吞吐率。OpenAI-compatible 测试请求会请求标准的 `stream_options.include_usage`；不返回用量的端点仍可通过测试，但仅返回耗时指标。

调用时应传入与应用一致的 Provider 依赖（包括 `fetch` 与 `createId`）；测试场景还可额外提供 `now` 以获得确定性计时。

## 确定性仿真 Provider

针对离线 Agent 循环、迷你 Harness 与集成测试，可结合 [`createFauxChatProvider`](../../packages/ai-providers/src/faux-provider.ts) 与 `fauxResponse`、`fauxText`、`fauxThinking`、`fauxToolCall`、`fauxInvalidToolCall` 及 `fauxError` 使用：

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

确定性仿真 Provider 输出符合规范的 `UIMessageChunk` 流，在发射前与分片间检查 `AbortSignal`，将请求快照记录到 `provider.getState().requests`，并可按 `sessionId` 模拟前缀缓存命中。启用 `simulatePromptCache: true` 时，它严格遵循与真实适配器完全一致的非缓存 `inputTokens` 记账口径（`inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens === totalTokens`），使缓存用量断言在仿真与真实 Provider 之间保持完全统一。

从仓库根目录运行包校验命令：

```bash
pnpm --filter @mico/ai-providers test
pnpm --filter @mico/ai-providers typecheck
```

测试文件统一存放在 `packages/ai-providers/src/__tests__/` 下并与源码目录结构镜像对应：`adapters/` 对应线上协议适配，`replay/` 对应历史重放与标识符规则，`transport/` 对应 URL、错误与请求协商，`streaming/` 对应解析器与发射器。根目录模块在测试根目录拥有同名对应测试。
