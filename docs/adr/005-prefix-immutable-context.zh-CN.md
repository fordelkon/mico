# ADR-005 稳定上下文前缀与安全压缩

[English](005-prefix-immutable-context.md) · [上下文与记忆](../architecture/context-and-memory.zh-CN.md)

- 状态：已采纳
- 日期：2026-12-17
- 提交：`025e622`, `e5bbe94`, `e51a3c4`, `057890a`, `ec092bc`, `35537f5`

## 背景

长编码会话可能超过模型输入预算。随意截断会拆散工具交互、移除项目约束或使缓存前缀失效。重试也需要稳定的准入上下文。

## 决策

每次尝试构建一次静态前缀，按稳定顺序加入可选引用。新增局部指导置于工具交互之后。[观察压缩](008-hybrid-retrieval-and-context-folding.zh-CN.md)可能改变历史投影，此时应使不兼容的供应商续接 ID 失效。在安全边界生成摘要，推进持久化检查点前验证来源。

附加临时计量提示前，为兼容的子代理分支捕获父级前缀。子代理可独立压缩历史，父级检查点不随之推进。

## 影响

稳定输入可复用供应商缓存。安全切点保持工具调用和结果成对。回合中可缩短工作历史，持久化覆盖范围仅推进至符合条件的已完成回合。

## 未采用的方案

只按 Token 数丢弃消息可能留下孤立的工具结果。每次观察后重建前缀会减少缓存复用，也使重试难以比较。

## 实现依据

[`ring-assembly.ts`](../../packages/coding-agent/src/runtime/context/ring-assembly.ts) · [`optional-references.ts`](../../packages/coding-agent/src/runtime/context/optional-references.ts) · [`step-preparer.ts`](../../packages/coding-agent/src/runtime/step/preparer.ts) · [`replay-anchors.ts`](../../packages/coding-agent/src/context/replay/replay-anchors.ts) · [`compactor.ts`](../../packages/coding-agent/src/runtime/compaction/compactor.ts) · [`CompactionRepo`](../../src/main/ai/session/stores/compaction-repo.ts) · [`CompactionTurnAdmission.tla`](../../packages/coding-agent/models/CompactionTurnAdmission.tla) · [`compaction.ts`](../../packages/coding-agent/src/agents/orchestration/policies/compaction.ts)
