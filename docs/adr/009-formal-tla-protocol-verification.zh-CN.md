# ADR-009 · 用 TLA+ 验证协议

[English](009-formal-tla-protocol-verification.md)

- 状态　已采纳
- 日期　2026-12-23
- 依据　`e0d2df5`、`b14c06e`、`3248574`、`827e13c`、`42d229a`、`8fba26e`

## 背景

回合准入、重试、日志、记忆提交、文件修改、排队与更正、窗口审批、MCP 连接复验等状态机相互影响。单元与集成测试只能覆盖选定的调度，容易漏掉取消、崩溃、过期审批和版本竞争交织的情况。

## 决策

将可执行的 `.tla` 与 `.cfg` 文件放在负责该协议的模块旁。[模型清单](../architecture/evaluation-and-verification.zh-CN.md#形式化验证tla)列出有限状态下的性质和仍需运行时验证的行为。[CI](../../.github/workflows/ci.yml) 在形式化与离线任务中执行 `pnpm verify:tla`。[验证器](../../scripts/formal/verify-tla.mjs)发现文件对并并发检查。配置缺失、出现警告、退出码非零或缺少成功标记时均失败。

## 后果

有限状态穷举能发现竞态、死锁和不变量破坏。模型与代码相邻，便于一并评审，也增加维护成本。TLC 验证的是有界模型中的协议逻辑，TypeScript 实现仍需单元和端到端测试。

## 未采用的方案

仅使用随机或集成测试很难覆盖崩溃与多窗口交错。把所有模型集中到独立目录容易使模型与实现脱节。

## 证据

[验证器](../../scripts/formal/verify-tla.mjs)、[核心循环](../../packages/agent-core/models/)、[编程智能体](../../packages/coding-agent/models/)、[MCP 复验](../../src/main/ai/mcp/models/McpCallRevalidation.tla)、[记忆提交](../../src/main/ai/memory/models/MemoryStoreMvcc.tla)、[审批生命周期](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla)、[评测与验证](../architecture/evaluation-and-verification.zh-CN.md)。
