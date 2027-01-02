# Provider 协议、归一化与测试

[English](provider-protocols.md) · [架构总览](README.zh-CN.md) · [Provider 包文档](../../packages/ai-providers/README.zh-CN.md) · [ADR-004](../adr/004-provider-normalization.zh-CN.md) · [分层架构](layered-harness.zh-CN.md) · [交互图](../diagrams/mico-ai-providers.zh-CN.html)

`@mico/ai-providers` 是[编程代理](layered-harness.zh-CN.md)的传输层。它把 HTTP/SSE/NDJSON 转为 [`ProviderStreamPart`](../../packages/ai-providers/src/contracts/stream.ts)，即界面分片与 `provider-finish` 记录的联合类型。结束记录包含结束原因、可选的续接信息与用量。模型循环负责工具派发，宿主负责策略。

**为什么界面出现了工具调用，却没有执行？** 沿[参数流](../diagrams/mico-provider-stream.zh-CN.html)从预览追到完整输入。[流读取器](../../packages/agent-core/src/loop/assistant-stream.ts)接收完整回复后，[模型循环](../../packages/agent-core/src/loop/model-loop.ts)才记录步骤。随后[工具注册表](tools-skills-mcp.zh-CN.md)检查符合条件的操作。缺少结束标记与授权拒绝发生在不同阶段。

![模型发现与对话协议依托共享契约解耦。每次对话请求通过注册表分派至单一协议适配器，并向 agent-core 返回归一化流分片。](../diagrams/mico-ai-providers.zh-CN.svg)

快速跳转至 [支持的 Provider](#支持的-provider) · [跨 Provider 重放与 Prompt Caching](#跨-provider-重放与-prompt-caching) · [模型参数](#模型参数) · [Base URL](#base-url) · [模型发现](#模型发现) · [工具传输](#工具传输) · [Provider 失败分类与完成边界](#provider-失败分类与完成边界) · [Provider 测试](#provider-测试) · [确定性仿真 Provider](#确定性仿真-provider)

## 支持的 Provider

- `openai-responses` — OpenAI Responses API（[适配器](../../packages/ai-providers/src/protocols/openai-responses/adapter.ts)）
- `openai-compatible` — 兼容 Chat Completions 的端点（[适配器](../../packages/ai-providers/src/protocols/openai-compatible/adapter.ts)）
- `anthropic-compatible` — 兼容 Anthropic Messages 的端点（[适配器](../../packages/ai-providers/src/protocols/anthropic/adapter.ts)）
- `ollama` — Ollama 原生 `/api/chat` API（[适配器](../../packages/ai-providers/src/protocols/ollama/adapter.ts)）

所有适配器均在 `ChatProvider` 上暴露只读的 `provider`、`modelId` 元数据以及 `getProtocolCapabilities()`（例如 Anthropic 报告 `thinkingMode: 'adaptive' | 'budget'`，OpenAI Responses 报告 `supportsStatefulContinuation: true`），输出 `reasoning-start`、`reasoning-delta`、`reasoning-end` 与文本分片，并在 `provider-finish` 上报告归一化的 `ProviderUsage` 计数器（当上游协议提供时，包含 `inputTokens`、`cachedInputTokens`、`cacheWriteTokens`、`outputTokens`、`reasoningTokens` 与 `totalTokens`）。在所有适配器中（包括在顶层或 `prompt_tokens_details` 下上报 `cache_creation_input_tokens` 或 `cache_write_tokens` 的 OpenAI-compatible 网关），`inputTokens` 均统计**非缓存**输入 Token，因此在这些计数器存在时始终满足 `inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens === totalTokens`。

消息历史由调用方应用持有。特定于 Provider 的重放数据通过 `providerMetadata` 与 `replay` 字段承载：

- **Anthropic** 在推理分片上保留推理签名与 `redacted_thinking` 块，并[合并连续的 `user` 角色消息](../../packages/ai-providers/src/protocols/anthropic/wire-framing.ts)（包括紧跟纠偏或提醒文本的 `tool_result` 块），确保严格的 Bedrock/Vertex 网关不会拒绝相邻的用户回合，且滚动缓存断点能够锚定在相互独立的回合上。
- **OpenAI Responses** 同时支持 [`previous_response_id` 有状态续接](../../packages/ai-providers/src/protocols/openai-responses/continuation.ts)与无状态加密推理重放：每当缺少 `previous_response_id` 且 `thinkingEffort !== 'none'` 时，请求会自动附带 `include: ['reasoning.encrypted_content']`（通过 `reasoningEncryptedContent` 独立协商），在单次响应中按 `output_index` 键控保留多个加密推理项，并在 `'default'`、`'auto'` 以及显式思考等级之间正确重放。
- **OpenAI-compatible** 适配器在跨工具调用回合中保留同 Provider 的 `reasoning_content`，并通过在每个增量分片中选取首个非空别名，对网关镜像的推理别名字段（`reasoning_content`、`reasoning`、`reasoning_text`）去重，确保推理内容既不会丢失也不会重复发射。

## 跨 Provider 重放与 Prompt Caching

`createChatProvider` 在每次流请求时依据目标协议的调用 ID 规则（定义于[对话注册表描述符](../../packages/ai-providers/src/registry.ts)）运行一次 [`transformMessages`](../../packages/ai-providers/src/replay/transform-messages.ts)。适配器接收规整后的历史记录，且不修改调用方传入的原始输入。

- 由中止或崩溃遗留的孤儿 `tool-call` 分片会通过合成的错误 `tool-result` 消息闭合；缺少前置待决调用的无配对孤儿 `tool-result` 分片则会被剥离，避免上游 API 拒绝残缺的调用/结果配对。
- 跨 Provider 或跨模型重放历史时，异构推理块与续接锚点会被剥离。
- 当目标协议对字符集或长度施加限制时，[工具调用 ID](../../packages/ai-providers/src/replay/tool-call-ids.ts) 会被确定性地清洗，同时保持调用/结果配对一致。

在 `provider.stream()` 中传入 `cacheRetention`（`'none' | 'short' | 'long'`）、`sessionId` 与可选的 `toolChoice`（`'auto' | 'none'`），即可启用 Prompt Caching，同时在汇总/压缩步骤中保持工具声明完整不变：

- **Anthropic** 在 `tools[last]`、`system` 与最近两个符合条件的 user/tool-result 回合上附加最多 4 个 `cache_control` 断点（`'long'` 模式附带 `ttl: '1h'`）。
- **OpenAI 协议** 转发经 64 码位哈希截断的 `clampPromptCacheKey`（超过 64 码位时通过 `_<hash>` 后缀保留唯一性；Responses API 在 `'long'` 模式下另附带 `prompt_cache_retention: '24h'`）。
- **`ollama`** 在 `toolChoice === 'none'` 时省略 `tools` 字段（因为 `/api/chat` 没有原生的 `tool_choice: 'none'`）。
- **会话路由亲和性**：当提供 `sessionId` 且 `cacheRetention !== 'none'` 时，Anthropic、OpenAI Responses 与 OpenAI-compatible 适配器会发送不覆盖自定义值的 `x-session-id` 亲和性请求头。

## 模型参数

[工厂](../../packages/ai-providers/src/create-provider.ts)用 `configuration.parameters` 补齐缺失字段。显式请求中的采样参数和输出上限优先。[自定义请求头](../../packages/ai-providers/src/transport/request-context.ts)按名称合并，忽略大小写。`extraBody` 在原生字段之后浅合并，可以替换整个嵌套对象，但 `model` 与 `stream: true` 保持固定。

| 协议 | 原生参数映射 |
| --- | --- |
| [Responses](../../packages/ai-providers/src/protocols/openai-responses/request.ts) | `maxTokens` 映射为 `max_output_tokens`。开启推理时省略 `temperature` 与 `top_p`。 |
| [Chat Completions](../../packages/ai-providers/src/protocols/openai-compatible/request.ts) | `useMaxCompletionTokens` 把 `max_tokens` 切换为 `max_completion_tokens`。开启推理时省略 `temperature` 与 `top_p`。支持惩罚、停止序列与随机种子。 |
| [Messages](../../packages/ai-providers/src/protocols/anthropic/request.ts) | 有效的思考力度可搭配 `thinkingBudget` 指定 token 预算。开启思考时省略 `temperature`、`top_p`、`top_k`。否则 `temperature` 优先于 `top_p`。 |
| [Ollama](../../packages/ai-providers/src/protocols/ollama/request.ts) | `contextWindow` 与 `maxTokens` 分别对应 `options.num_ctx` 和 `options.num_predict`。采样、惩罚、随机种子和停止序列也写入 `options`。 |

[`ThinkingSelection`](../../packages/protocol/src/reasoning/reasoning.ts) 支持 `default`、`none`、`auto` 以及从 `minimal` 到 `max` 的显式思考力度。具体可用选项取决于模型。`@mico/protocol` 中的[推理选择与覆盖](../../packages/protocol/src/reasoning/reasoning.ts)规整已配置的等级，将显式力度映射至最近的允许等级，距离相同时取较高者（调用方直接从 `@mico/protocol` 导入 `resolveThinkingSelection`、`applyReasoningCapabilityOverrides` 等辅助函数）。`parameters.reasoningEnabled: false` 使推理能力查询返回空值，并向适配器传递 `default`。在支持该选项的 Anthropic 端点上，显式 `none` 请求禁用思考。

在应用中可将 LM Studio 作为自定义 `openai-compatible` Provider 接入，直接填写其 OpenAI 兼容服务端点即可。

## Base URL

URL 解析由 [`transport/url.ts`](../../packages/ai-providers/src/transport/url.ts) 负责：

- 对于 `openai-compatible`、`openai-responses` 与 `anthropic-compatible` Provider，`baseUrl` 表示 API 根路径。末尾的版本段（如 `/v1`、`/v2` 或 `/v3`）会被保留，并在其后拼接协议端点；不带版本号的根路径会自动补全惯例的 `/v1` 回退；已包含完整协议端点路径的 URL 也会被直接接受且不会重复拼接。
- `ollama` 使用原生 `/api/...` 端点，绝不会追加 `/v1` 回退。
- 所有适配器都会保留已配置的网关路径前缀，例如 `https://gateway.example/ollama`。

## 模型发现

[`discoverModels`](../../packages/ai-providers/src/discovery/discover-models.ts) 与对话协议适配器及注册表解耦。其[模型解析器](../../packages/ai-providers/src/discovery/parse-models.ts)修剪模型 ID 的首尾空白、跳过缺失 ID 的条目、同一 ID 只保留第一项，并从兼容的模型列表提取可选的 `contextWindow`、`maxTokens`、`capabilities` 和 `pricing`。价格统一换算为每百万 token 的金额，缺失的元数据保持为空。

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
| `ollama` | `/api/tags` | 可选 Bearer token |
| `openai-responses` | `/v1/models` | 可选 Bearer token |
| `openai-compatible` | `/v1/models` | 可选 Bearer token |
| `anthropic-compatible` | `/v1/models` | `anthropic-version` 与可选的 `x-api-key`。提供密钥且收到 401 时用 Bearer 认证重试一次。 |

## 工具传输

[![流式参数何时才算完整？](../diagrams/mico-provider-stream.zh-CN.svg)](../diagrams/mico-provider-stream.zh-CN.html)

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

收到 `400` 或 `422` 后，[请求协商器](../../packages/ai-providers/src/negotiation/request-negotiator.ts)（依托 [`candidate-planner.ts`](../../packages/ai-providers/src/negotiation/candidate-planner.ts) 与 [`rejection-hints.ts`](../../packages/ai-providers/src/negotiation/rejection-hints.ts)，并与 [`ProviderNegotiation.tla`](../../packages/ai-providers/models/ProviderNegotiation.tla) 对应）先排除明确的上下文溢出，再尝试有限的备选请求。当 Anthropic 兼容端点明确拒绝禁用思考时，协商器可以从 `none` 改试自适应 `low`，再在支持时尝试最小思考预算。一般参数错误不会触发启用思考。对于 `cacheControlTtl` 和 `promptCacheRetention` 等可选特性，协商器优先逐个移除，之后才尝试累积移除。Anthropic 自适应思考使用 `max` 时，可以先尝试 `high` 再切换至 token 预算。HTTP 返回成功后才将协商结果记入当前 provider 实例。该过程发生在消费流之前，与[模型步骤重试](../../packages/agent-core/src/retry/model-step-retry.ts)分开。

## Provider 失败分类与完成边界

从包根导出的 `ProviderError`（[`contracts/errors.ts`](../../packages/ai-providers/src/contracts/errors.ts)）由 [`transport/http-errors.ts`](../../packages/ai-providers/src/transport/http-errors.ts) 与 [`transport/retry-timing.ts`](../../packages/ai-providers/src/transport/retry-timing.ts) 的 HTTP/传输错误分类填充，携带安全的 `message` 与 `kind` 字段：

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

[`testChatProvider`](../../packages/ai-providers/src/probe.ts) 向已配置的模型发送真实请求并消费完整响应，检查连通性与流完整性。请求可能产生费用。该工具测量耗时，不评判文本质量。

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

`durationMs` 始终存在。即使用量缺失，也可根据首个文本或推理增量计算 `timeToFirstTokenMs`。`outputTokens` 与 `tokensPerSecond` 取决于 provider 返回的指标。缺失原生速率时，可根据已报告的输出 token 数及从首 token 到完成的时间估算。

调用时应传入与应用一致的 Provider 依赖（包括 `fetch` 与 `createId`）；测试场景还可额外提供 `now` 以获得确定性计时。

## 确定性仿真 Provider

离线循环和集成测试从[测试子路径](../../packages/ai-providers/package.json)导入 [`createFauxChatProvider`](../../packages/ai-providers/src/faux-provider.ts) 与响应构造函数（具体实现位于 [`src/faux/`](../../packages/ai-providers/src/faux/)）。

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

确定性仿真 Provider 输出符合规范的 `ProviderStreamPart` 流，在发射前与分片间检查 `AbortSignal`，将请求快照记录到 `provider.getState().requests`，并可按 `sessionId` 模拟前缀缓存命中。启用 `simulatePromptCache: true` 时，它严格遵循与真实适配器完全一致的非缓存 `inputTokens` 记账口径（`inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens === totalTokens`），使缓存用量断言在仿真与真实 Provider 之间保持完全统一。

从仓库根目录运行包校验命令：

```bash
pnpm --filter @mico/ai-providers test
pnpm --filter @mico/ai-providers typecheck
```

测试文件统一存放在 `packages/ai-providers/src/__tests__/` 下并与源码目录结构镜像对应：`protocols/` 对应线协议与报文规划，`negotiation/` 对应自适应请求协商，`replay/` 对应历史重放与工具调用 ID 规则，`transport/` 对应 URL、请求头与 HTTP/传输错误，`streaming/` 对应线编解码、发射器、标签思考与工具调用组装。顶层入口模块测试（`discovery.test.ts`、`faux-provider.test.ts`、`probe.test.ts`）位于测试根目录。
