# ADR-004 Provider 规整与有界协商

[English](004-provider-normalization.md) · [Provider 协议](../architecture/provider-protocols.zh-CN.md)

- 状态：已采纳
- 日期：2026-12-17
- 依据：`d74c584`、`1a70024`、`a2a366e`、`46fddce`、`320a088`

## 背景

OpenAI Responses、Chat Completions、Anthropic Messages 和 Ollama 在请求格式、流事件、工具调用分片、用量与错误语义上各不相同。把差异带入模型循环会增加协议分支，也会使历史重放的行为不一致。

## 决策

适配器将各协议的 HTTP/SSE/NDJSON 事件转换为 `ProviderStreamPart`。共享重放逻辑在序列化之前修复跨协议历史。请求协商器先单独尝试移除可选特性，再累积回退，只有重试成功后才记住变更。原生完成标志、用量和错误采用统一表示。

## 影响

模型循环只消费一种 provider 契约，可用 `@mico/ai-providers/testing` 中的确定性仿真 provider 验证。真实连通性检查使用包根入口的 `testChatProvider`。新增协议必须实现适配与规整契约，并限制协商尝试，避免无限重试。

## 未采用的方案

为每个 provider 引入单独的第三方 SDK 会增加依赖，也不便直接控制各协议行为。在 `agent-core` 中添加 provider 条件分支会让执行策略依赖传输细节。

## 源码依据

[`createChatProvider`](../../packages/ai-providers/src/create-provider.ts) · [`providerDescriptors`](../../packages/ai-providers/src/provider-registry.ts) · [`ProviderStreamPart`](../../packages/ai-providers/src/provider/contracts.ts) · [`transformMessages`](../../packages/ai-providers/src/replay/transform-messages.ts) · [`request-negotiator.ts`](../../packages/ai-providers/src/transport/request-negotiator.ts) · [`package.json`](../../packages/ai-providers/package.json)
