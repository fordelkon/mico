# ADR-006 宿主管理外部操作

[English](006-side-effect-governance.md) · [工具、技能与 MCP](../architecture/tools-skills-mcp.zh-CN.md)

- 状态：已采纳
- 日期：2026-12-17
- 提交：`1b78bc2`, `f58a243`, `6b2c54e`, `63d936d`, `827e13c`, `42d229a`, `ec092bc`, `163a4d3`, `739abe3`, `ba7d2ff`

## 背景

工具能读写项目文件、启动进程和调用已审核的 MCP 服务。记忆写入也会影响后续回合。模型可以提议执行工作，授权必须由宿主管理。

## 决策

宿主提供策略、审批及执行服务。交互式决定绑定发起请求的窗口，并记录决策来源。审批后重新核对文件目标，派发前重新验证 MCP 定义。压缩时保留会话污点，记忆写入由宿主标记来源。

沙箱访问范围和审批策略独立设置。Turbo 模式直接批准普通命令前检查实际操作系统隔离。RunCode 的嵌套调用也受治理，子注册表受父级权限限制。

## 影响

符合条件的调用可使用会话规则、持久授权或可选分类器。钩子要求确认时跳过这些途径。即使审核期间设置发生变化，授权和派发目标也必须一致。

## 未采用的方案

由模型指定端点或允许渲染层直接访问文件系统会跨越信任边界。已审核的服务器或工具可能变化，因此发现阶段的确认无法单独授权后续调用。

## 实现依据

[`authorizeTool`](../../packages/coding-agent/src/governance/authorization/evaluator.ts) · [`taint-trifecta.ts`](../../packages/coding-agent/src/runtime/guards/taint-trifecta.ts) · [`ToolApprovals`](../../src/main/ai/session/approvals.ts) · [`AuthorizationLedger`](../../src/main/ai/session/authorization-ledger.ts) · [`revalidation.ts`](../../src/main/ai/mcp/revalidation.ts) · [`governance.ts`](../../packages/coding-agent/src/knowledge/memory/governance.ts) · [`McpCallRevalidation.tla`](../../src/main/ai/mcp/models/McpCallRevalidation.tla) · [`MemoryStoreMvcc.tla`](../../src/main/ai/memory/models/MemoryStoreMvcc.tla) · [`canAutoApprove`](../../packages/coding-agent/src/governance/authorization/permission-policy.ts)
