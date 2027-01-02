# @mico/ai-providers

[English](README.md) · [Provider 协议](../../docs/architecture/provider-protocols.zh-CN.md) · [交互图](../../docs/diagrams/mico-ai-providers.zh-CN.html) · [流式处理流程](../../docs/diagrams/mico-provider-stream.zh-CN.html)

[包根入口](src/index.ts)导出 `createChatProvider`、`discoverModels`、`testChatProvider` 以及纯线协议规划函数 `resolveOpenAIResponsesChain` 与 `planAnthropicWireFraming`。[测试子路径](src/faux-provider.ts)为离线测试提供脚本化响应。适配器处理传输、重放和用量。[模型循环](../agent-core/README.zh-CN.md)负责步骤顺序，[`@mico/coding-agent`](../coding-agent/README.zh-CN.md) 负责工具授权与会话编排。

![模型发现与对话协议依托共享契约解耦，返回与协议无关的数据。](../../docs/diagrams/mico-ai-providers.zh-CN.svg)

## 快速开始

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

流中产出包内自有的 [`ProviderStreamPart`](src/contracts/stream.ts)（来自 `@mico/protocol` 的 `ProviderStreamChunk` 与 `provider-finish`），不依赖 Vercel `ai` SDK。`provider.stream()` 的 `thinkingEffort` 与 `signal` 均已可选，适配器提供 `getProtocolCapabilities()`（例如 Anthropic 通过该方法报告 `thinkingMode: 'adaptive' | 'budget'`）。请将 `provider-finish` 与界面分片分开处理。流提前结束会抛出 `ProviderError('incomplete_stream')`。原生输出超限的结束原因为 `length`。不要派发仍不完整的 `tool-input-delta`。

## 支持的 Provider

| Provider | 对话端点 | 模型发现 | 适配器 |
| --- | --- | --- | --- |
| `openai-responses` | `/v1/responses` | `/v1/models` | [Responses](src/protocols/openai-responses/adapter.ts) |
| `openai-compatible` | `/v1/chat/completions` | `/v1/models` | [Chat Completions](src/protocols/openai-compatible/adapter.ts) |
| `anthropic-compatible` | `/v1/messages` | `/v1/models` | [Messages](src/protocols/anthropic/adapter.ts) |
| `ollama` | `/api/chat` | `/api/tags` | [Ollama](src/protocols/ollama/adapter.ts) |

表中路径假定 API 根地址没有版本号。[URL 解析](src/transport/url.ts)保留网关前缀和结尾的版本段。[模型发现](src/discovery/discover-models.ts)返回去重后的模型 ID、显示名称与可用的限制参数、能力和定价。

## 按行为定位源码

- [契约目录](src/contracts/)包含无 Zod 依赖的纯叶子定义，覆盖 [Provider](src/contracts/provider.ts)（含乐观思考力度默认值）、[流](src/contracts/stream.ts)、[消息](src/contracts/messages.ts)、[模型发现](src/contracts/discovery.ts)、[错误](src/contracts/errors.ts)与 [JSON 辅助](src/contracts/json.ts)。该目录仅引用同目录文件或 `@mico/protocol`。
- [对话注册表](src/registry.ts)仅负责对话协议分派，关联各协议端点、[调用 ID 策略](src/replay/tool-call-ids.ts)与 [src/protocols/](src/protocols/) 下相互隔离的协议适配器。[模型发现](src/discovery/discover-models.ts)与[响应解析](src/discovery/parse-models.ts)与对话适配器、流处理、重放及请求协商解耦。[工厂](src/create-provider.ts)合并模型默认参数和请求覆盖项，每个流调用一次 [`transformMessages`](src/replay/transform-messages.ts)。
- `@mico/protocol` 中的[推理选择](../protocol/src/reasoning/reasoning.ts)（`resolveThinkingSelection`、`applyReasoningCapabilityOverrides`、`snapReasoningLevel`）处理已配置的思考力度，调用方直接从 `@mico/protocol` 导入这些运行时辅助函数。[请求协商](src/negotiation/request-negotiator.ts)（搭配[候选规划](src/negotiation/candidate-planner.ts)与[拒绝提示](src/negotiation/rejection-hints.ts)，与 [ProviderNegotiation.tla](models/ProviderNegotiation.tla) 对应）在 HTTP 重试成功后记住回退选择。参见[模型参数](../../docs/architecture/provider-protocols.zh-CN.md#模型参数)与[缓存和重放规则](../../docs/architecture/provider-protocols.zh-CN.md#跨-provider-重放与-prompt-caching)。
- [线编解码](src/streaming/wire-codec.ts)、[分片发射器](src/streaming/chunk-emitters.ts)、[标签思考](src/streaming/tagged-thinking.ts)与[工具组装](src/streaming/tool-calls.ts)规整流式分片并产出完整或无效工具输入（调用方仍须校验参数与权限）。[Provider 错误](src/contracts/errors.ts)与 [HTTP 错误分类](src/transport/http-errors.ts)（配合[重试计时](src/transport/retry-timing.ts)）区分限流、配额耗尽和上下文超限。
- 真实连通性检查使用 [`testChatProvider`](src/probe.ts)，会发送可能计费的请求。[离线测试](../../docs/architecture/provider-protocols.zh-CN.md#确定性仿真-provider)请从 `@mico/ai-providers/testing` 导入 `createFauxChatProvider` 与 `fauxResponse`（由 [faux-provider.ts](src/faux-provider.ts) 转导出自 [src/faux/](src/faux/)）。

## 验证

运行 `pnpm --filter @mico/ai-providers test` 与 `pnpm --filter @mico/ai-providers typecheck`。测试按源码结构放入 [src/__tests__/](src/__tests__/)。
