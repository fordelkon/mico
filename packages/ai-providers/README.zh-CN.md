# @mico/ai-providers

[English](README.md) · [Provider 协议](../../docs/architecture/provider-protocols.zh-CN.md) · [交互图](../../docs/diagrams/mico-ai-providers.zh-CN.html) · [流式处理流程](../../docs/diagrams/mico-provider-stream.zh-CN.html)

[包根入口](src/index.ts)导出 `createChatProvider`、`discoverModels`、`testChatProvider` 以及纯线协议规划函数 `resolveOpenAIResponsesChain` 与 `planAnthropicWireFraming`。[测试子路径](src/faux-provider.ts)为离线测试提供脚本化响应。适配器处理传输、重放和用量。[模型循环](../agent-core/README.zh-CN.md)负责步骤顺序，[`@mico/coding-agent`](../coding-agent/README.zh-CN.md) 负责工具授权与会话编排。

![模型发现与对话使用同一注册表，返回与协议无关的数据。](../../docs/diagrams/mico-ai-providers.zh-CN.svg)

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

流中产出包内自有的 [`ProviderStreamPart`](src/provider/contracts.ts)（来自 `@mico/protocol` 的 `ProviderStreamChunk` 与 `provider-finish`），不依赖 Vercel `ai` SDK。`provider.stream()` 的 `thinkingEffort` 与 `signal` 均已可选，适配器提供 `getProtocolCapabilities()` 与 `resetNegotiation()`。请将 `provider-finish` 与界面分片分开处理。流提前结束会抛出 `ProviderError('incomplete_stream')`。原生输出超限的结束原因为 `length`。不要派发仍不完整的 `tool-input-delta`。

## 支持的 Provider

| Provider | 对话端点 | 模型发现 | 适配器 |
| --- | --- | --- | --- |
| `openai-responses` | `/v1/responses` | `/v1/models` | [Responses](src/adapters/openai-responses.ts) |
| `openai-compatible` | `/v1/chat/completions` | `/v1/models` | [Chat Completions](src/adapters/openai-compatible.ts) |
| `anthropic-compatible` | `/v1/messages` | `/v1/models` | [Messages](src/adapters/anthropic-compatible.ts) |
| `ollama` | `/api/chat` | `/api/tags` | [Ollama](src/adapters/ollama.ts) |

表中路径假定 API 根地址没有版本号。[URL 解析](src/transport/url.ts)保留网关前缀和结尾的版本段。[模型发现](src/discovery.ts)返回去重后的模型 ID、显示名称与可用的限制参数、能力和定价。

## 按行为定位源码

- [Provider 契约](src/provider/contracts.ts)定义适配器、传输、流处理和重放共用的请求、流和模型发现类型。适配器和请求协商器还共用[思考力度默认值](src/provider/thinking-preferences.ts)。这两个模块只引用同目录的契约和 `@mico/protocol`。
- [注册表](src/provider-registry.ts)关联端点、发现方案、调用 ID 策略和适配器。[工厂](src/create-provider.ts)合并模型默认参数和请求覆盖项，每个流调用一次 [`transformMessages`](src/replay/transform-messages.ts)。
- [推理选择](src/reasoning.ts)处理已配置的思考力度。[请求协商](src/transport/request-negotiator.ts)在 HTTP 重试成功后记住回退选择。参见[模型参数](../../docs/architecture/provider-protocols.zh-CN.md#模型参数)与[缓存和重放规则](../../docs/architecture/provider-protocols.zh-CN.md#跨-provider-重放与-prompt-caching)。
- [工具组装](src/streaming/tool-calls.ts)产出完整或无效输入。调用方仍须检查参数与权限。[Provider 错误](src/transport/provider-error.ts)区分限流、配额耗尽和上下文超限。
- 真实连通性检查使用 [`testChatProvider`](src/testing.ts)，会发送可能计费的请求。[离线测试](../../docs/architecture/provider-protocols.zh-CN.md#确定性仿真-provider)请从 `@mico/ai-providers/testing` 导入 `createFauxChatProvider` 与 `fauxResponse`。

## 验证

运行 `pnpm --filter @mico/ai-providers test` 与 `pnpm --filter @mico/ai-providers typecheck`。测试按源码结构放入 [src/__tests__/](src/__tests__/)。
