# ADR-008 混合 BM25 检索与非破坏性上下文折叠

[English](008-hybrid-retrieval-and-context-folding.md) · [上下文与记忆](../architecture/context-and-memory.zh-CN.md)

- 状态：已采纳
- 日期：2026-12-23
- 提交：`057890a`, `42d229a`, `827e13c`, `b168bc4`, `ec092bc`, `163a4d3`, `ba7d2ff`

## 背景

子串匹配容易漏掉双语标识符和拼写偏差，还可能因为描述明确排除了某个主题而把该技能排在前面。重复读取和长日志也会消耗输入预算。

## 决策

技能和 MCP 发现采用混合 BM25。分开计量正向词和排除词，优先精确标识符，证据不足时放弃推荐。记忆共用底层文本、模糊匹配、BM25 与邻近度原语，同时单独执行考虑快照可见性、证据变化与各类召回预算的排序路径。缩短观察投影并折叠已完成的探索，保留可通过句柄找回的产物。软阈值压缩前核对[摘要边界](005-prefix-immutable-context.zh-CN.md)及预计缓存重建成本。

自动发现探索片段时，排除标记为修改工作区的 RunCode 调用。溢出结果仍可通过观察句柄找回。

## 影响

检索在本地运行。代理可用 `ReadToolResult` 找回留存证据。缩短前缀时必须使过期的续接锚点失效。仅覆盖当前版本的检索索引无法准确回答所有历史查询。

## 未采用的方案

外部向量服务会增加本地查询的依赖。折叠时改写已存历史会移除审计和重放所需的证据。当短预览已经够用时，为每个大结果生成摘要会额外调用模型。

## 实现依据

[`text-primitives.ts`](../../packages/coding-agent/src/knowledge/search/text-primitives.ts) · [`hybrid-bm25.ts`](../../packages/coding-agent/src/knowledge/search/hybrid-bm25.ts) · [`ranking.ts`](../../packages/coding-agent/src/knowledge/memory/recall/ranking.ts) · [`selection.ts`](../../packages/coding-agent/src/knowledge/memory/recall/selection.ts) · [`search.ts`](../../packages/coding-agent/src/knowledge/memory/recall/search.ts) · [`TurnObservations`](../../packages/coding-agent/src/context/observations/projection-state.ts) · [`pipeline`](../../packages/coding-agent/src/context/pipeline/) · [`FoldContext`](../../packages/coding-agent/src/tools/context/fold-context-tool.ts) · [`folds-repo.ts`](../../src/main/ai/session/stores/folds-repo.ts) · [`economics.ts`](../../packages/coding-agent/src/context/compaction/economics.ts) · [`computeFoldableSpans`](../../packages/coding-agent/src/context/pipeline/folding.ts)
