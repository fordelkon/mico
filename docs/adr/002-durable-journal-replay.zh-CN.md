# ADR-002 持久化日志与重放

[English](002-durable-journal-replay.md) · [存储与持久化](../architecture/storage-and-durability.zh-CN.md)

- 状态：已采纳
- 日期：2026-12-18
- 提交：`2aee22e`, `e28a3e6`, `f4d0cc3`, `c086952`, `b168bc4`, `163a4d3`, `40713a3`

## 背景

取消、渲染进程断开、进程故障或供应商错误都可能中断模型步骤和工具。崩溃后重跑工具可能重复触发外部操作。流式响应尚未完成时，用户也需要看到进展。

## 决策

将回合绑定到源检查点与执行配置。追加有序日志节点，并在[会话存储](007-sqlite-mvcc-cas-storage.zh-CN.md)中分别记录工具意图、开始与结算。结算后再发布最终结果。启动时标记中断的尝试，识别已开始但没有持久化结果的工具。重试前必须显式确认这些调用的结果。

子代理活动独立记录。启动时中止尚在运行的子代理，并让其待处理的引导消息过期。等待合并的工作树保留审核状态。

## 影响

重放保持调用顺序并使用已记录的结果。复核时运行、步骤和工具调用 ID 必须匹配。缺少结果时需由操作人判断外部动作是否生效。

## 未采用的方案

可见会话记录会丢失意图、未完成的工作及完整性元数据。重复整个回合可能重复执行已完成的工具。

## 实现依据

[`SessionRuns`](../../src/main/ai/session/runs.ts) · [`SessionEventLog`](../../src/main/ai/session/journal/event-log.ts) · [`SessionToolJournal`](../../src/main/ai/session/journal/tool-journal.ts) · [`SessionCheckpoints`](../../src/main/ai/session/journal/checkpoints.ts) · [`manageToolRecovery`](../../src/main/ai/session/tool-recovery.ts) · [`tool-journal-reconcile.ts`](../../src/main/ai/session/journal/tool-journal-reconcile.ts) · [`tool-journal-replay.ts`](../../src/main/ai/session/journal/tool-journal-replay.ts) · [`DurableJournal.tla`](../../packages/coding-agent/models/DurableJournal.tla) · [`SubagentRunsRepo`](../../src/main/ai/session/stores/subagent-runs-repo.ts)
