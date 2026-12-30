# ADR-003 分层代理宿主

[English](003-layered-agent-host.md) · [分层架构](../architecture/layered-harness.zh-CN.md)

- 状态：已采纳
- 日期：2026-12-18
- 依据：`e374d79`、`0cd0807`、`fb9e35e`、`0394c8b`、`ec092bc`、`4c3b914`

## 背景

桌面回合需要 SQLite 持久化、按窗口审批与关停协调。无头代理和确定性测试需要在没有 Electron 及桌面环境状态的条件下运行相同的模型与工具逻辑。将所有逻辑放在主进程中会增加复用与测试的成本。

## 决策

Provider 适配器和无策略模型循环保持独立于 Node 与 Electron。运行在 Node 中的编程代理通过端口接收存储和策略。桌面 `SessionHost` 为 `CodingAgent` 提供 SQLite 存储。无头入口 `createAgentSession` 直接将同一运行时适配为 `AgentSession`，使用内存存储和可选的 JSONL 历史。独立评测包调用公开会话工厂。

## 影响

准入、工具执行和压缩使用同一套实现。各宿主的持久化与审批仍需分别测试。例如，无头工厂默认拒绝审批请求，而测试工具在临时工作区中默认自动批准。

## 未采用的方案

桌面专用实现会让执行策略与宿主环境紧密绑定，难以构造确定性测试。为无头场景复制模型循环则会导致行为分歧。

## 源码依据

[`SessionHost`](../../src/main/ai/session/session-host.ts) · [`CodingAgent`](../../packages/agent-runtime/src/runtime/coding-agent.ts) · [`createAgentSession`](../../packages/agent-runtime/src/presets/create-agent-session.ts) · [`AgentSession`](../../packages/agent-runtime/src/runtime/agent-session.ts) · [`SessionStore`](../../packages/agent-runtime/src/ports/index.ts) · [`createTestHarness`](../../packages/agent-runtime/src/testing.ts) · [`architecture/process-imports`](../../scripts/lint/architecture.mjs)
