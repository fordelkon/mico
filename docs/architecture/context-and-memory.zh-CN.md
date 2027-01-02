# 上下文组装、观察生命周期、压缩与双时态记忆

[English](context-and-memory.md) · [架构总览](README.zh-CN.md) · [会话运行时](session-runtime.zh-CN.md) · [存储与持久化](storage-and-durability.zh-CN.md) · [工具、技能与 MCP](tools-skills-mcp.zh-CN.md) · [形式化验证](evaluation-and-verification.zh-CN.md#形式化验证tla) · [ADR-005](../adr/005-prefix-immutable-context.zh-CN.md) · [ADR-008](../adr/008-hybrid-retrieval-and-context-folding.zh-CN.md)

**哪次预算检查阻止了请求？** [回合准入](../../packages/coding-agent/src/runtime/turn/admission.ts)可能在新尝试创建前就拒绝输入。进入执行后，[步骤预算检查](../../packages/coding-agent/src/runtime/step/budget-gate.ts)在每次发送前复核投影。若大型工具结果使后续步骤超限，重复操作前先查[执行日志](storage-and-durability.zh-CN.md)。先前的调用可能已经改动了文件。

[![请求为什么在发送给模型前停止？](../diagrams/mico-context-assembly.zh-CN.svg)](../diagrams/mico-context-assembly.zh-CN.html)

| 问题 | 检查位置 |
| --- | --- |
| 回合开始时有哪些输入？ | [`captureTurnContext`](../../packages/coding-agent/src/runtime/turn/capture.ts) → [`prepareRing1Prefix`](../../packages/coding-agent/src/runtime/step/ring-assembly.ts) |
| 某条引用为什么被保留或跳过？ | [`admitOptionalReferences`](../../packages/coding-agent/src/runtime/step/optional-references.ts) → [`prepareStep`](../../packages/coding-agent/src/runtime/step/preparer.ts) |
| 哪些内容被缩短，缓存前缀从何处发生变化？ | [投影记录](../../packages/coding-agent/src/runtime/step/projection-snapshot.ts) → [块对比](../../packages/coding-agent/src/context/diagnostics/projection-diff.ts) → [桌面查询](../../src/main/ai/session/observability/projections/queries.ts) |
| 某条记忆为什么入选或消失？ | [快照](../../src/main/ai/memory/recall/context-snapshot.ts) → [共享排序逻辑](../../packages/coding-agent/src/knowledge/memory/recall/ranking.ts) → [主动搜索](../../packages/coding-agent/src/knowledge/memory/recall/search.ts)或[自动召回](../../packages/coding-agent/src/knowledge/memory/recall/selection.ts) |

## 提示词封装与前缀稳定性

[系统提示词](../../packages/coding-agent/src/context/prompt/system-prompt.ts)支持 `standard`、`frontier`、`minimal` 预设、自定义段落与宿主覆盖。[构建器](../../packages/coding-agent/src/context/assembly/context-builder.ts)为每条消息标注来源、层次与计量分类，并保证消息、条目、计量、轨迹与原始 Token 估算严格 1:1 对齐。启用缓存时，禁止调用工具的步骤可以保留工具定义并发送 `toolChoice: 'none'`。缓存命中取决于供应商和实际前缀。

### Ring-1 静态工作区上下文

1. 系统消息在前。[项目指导](../../packages/coding-agent/src/workspace/project-guidance.ts)依次查找 `AGENTS.override.md`、`AGENTS.md` 和 `CLAUDE.md`。选中的根文件以标明来源的用户上下文加入。加载器核对真实路径与文件身份，根文件上限 64 KiB，超过 32 KiB 产生大小诊断。
2. [MCP 元数据](../../packages/coding-agent/src/tools/mcp/server-map.ts)和可选项目引用进入静态工作区上下文。[技能目录](../../packages/coding-agent/src/runtime/step/skill-discovery.ts)在此前缀末尾按剩余预算加入。临时目录错误只进入当前回合。
3. 活跃分支约束通过独立的 `<session-constraints>` 用户消息置于历史之前。[检查点重放](../../packages/coding-agent/src/context/assembly/provider-messages.ts)把固定约束保留在历史摘要包装之外。可识别的更正仅在同一分支、作用域、优先级和字段内比较。
4. [记忆引用](../../packages/coding-agent/src/runtime/step/memory-reference.ts)在本次尝试内冻结。回合内成功保存或删除的记录会取代同键召回项。第一步先为目录分配可选空间，再考虑未完成的任务交接，最后考虑技能匹配。实际消息中，入选的技能匹配置于交接之前。显式调用技能时跳过建议。
5. [文件活动](../../packages/coding-agent/src/workspace/file-activity.ts)在 `Read`、`Write`、`Edit` 时发现局部指导。子目录指令上限 16 KiB，前端文件还可触发加载最多 4 KiB 的 `DESIGN.md` 选段。新指导固定在安全位置，避免插入工具调用及其结果之间。

### 瞬态尾部运行时计量器

[步骤计量](../../packages/coding-agent/src/runtime/step/metering.ts)（`buildRuntimeMeter`）构建经由 [`ContextBuilder.tryAdmit`](../../packages/coding-agent/src/context/assembly/context-builder.ts) 准入的临时尾部消息，并先捕获子代理分支。步数达到 60%、输入或成本达到 70%、剩余时间低至 30% 或到达验证间隔时均可触发提示。没有助手和工具历史的首步不会仅因输入占用而触发。启用 `FoldContext` 后，提示还可列出已完成探索片段及其键。

## 输入预算与校准

预算计算、近似 token 估算、基于服务商上报用量的 EMA 校准与瀑布式分桶归因定义于 [`context/budget.ts`](../../packages/protocol/src/context/budget.ts)、[`context/measurement.schema.ts`](../../packages/protocol/src/context/measurement.schema.ts)、[`model-profile.ts`](../../packages/coding-agent/src/runtime/session/model-profile.ts)、[`estimator.ts`](../../packages/coding-agent/src/context/budget/estimator.ts)、[`calibration.ts`](../../packages/coding-agent/src/context/budget/calibration.ts) 与 [`admission.ts`](../../packages/coding-agent/src/runtime/turn/admission.ts)。

### 输入预算公式

`resolveModelInputLimit(contextWindow, reserveTokens)` 计算模型可用输入空间：

```text
reserve = maxTokens（当其为有限非负数时）
          否则 min(16_384, ceil(contextWindow / 4))
modelInputLimit = max(1, contextWindow - reserve)
```

- **小窗口保护**：将默认输出预留上限设为窗口的 `1/4`，避免 `DEFAULT_COMPACTION_RESERVE_TOKENS = 16,384` 耗尽小上下文模型。例如 `8,192` token 窗口在未显式设置 `maxTokens` 时预留 `2,048`（`ceil(8192 / 4)`），保留 `6,144` 可用输入 token。
- **桌面端回退与宿主上限**：挂接了压缩器但模型 `contextWindow` 未知时，准入回退至 `DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS = 48,000`。当 `contextWindow` 已知时，`modelInputBudget` 替换该默认回退值；若宿主显式指定了预算，则取 `Math.min(explicitBudget, available)`，绝不抬高宿主上限。
- **关闭预算**：传入 `applicationInputBudgetTokens: false` 可禁用应用层输入预算限制（同时也是无压缩器独立执行器的默认行为）。

### 启发式估算器与 EMA 校准

估算器按 Unicode 码点计算 `ceil(ASCII / 4 + 非 ASCII)`。供应商报告用量时，步骤计量合计输入、缓存读取和缓存写入 Token，更新会话级指数移动平均。观测比例限制为 0.6 至 1.8，默认权重 0.3。新用量会重置上次报告以来的回收量。

### 可加 8 桶 Token 归因

`ContextTokenBreakdownSchema` 的八项数据仅包含估算值。逐步投影详情使用[独立契约](../../packages/protocol/src/context/projection.ts)。

| 分桶 | 归因内容 |
| --- | --- |
| `systemAndTools` | `system` 消息以及全部已声明工具的名称、描述与输入 Schema |
| `workspaceGuidance` | 根/子目录 `AGENTS.md`、`DESIGN.md`、指导诊断与工作区快照 |
| `skillsAndMcpCatalog` | L0 技能/MCP 地图、技能发现建议与显式调用的技能指令 |
| `recalledMemory` | 召回记忆 JSONL 摘要与 PlanFence 历史任务交接 |
| `compactionCheckpoint` | 历史对话检查点消息（可选字段；为 `0` 时省略） |
| `conversationText` | 真实用户/助手对话文本、运行时计量器与验证提醒 |
| `toolObservations` | `tool-call` / `tool-result` 的工具名、参数与输出 |
| `reasoning` | 助手 `reasoning` 分片 |

无论是在 `applyCalibrationToMeasurement` 按校准系数缩放时，还是在 `addContextMeasurementBucket` 拼接可选引用或裁剪观察时，都会原子更新分桶与总计，严格维持 `sum(breakdown) === estimatedInputTokens`。

## 观察生命周期、确定性压缩与上下文折叠

同一个工具结果可以有留存副本、供模型使用的简短预览及独立展示形式。[`TurnObservations`](../../packages/coding-agent/src/context/observations/projection-state.ts) 依据 [`INDEXABLE_OBSERVATIONS`](../../packages/coding-agent/src/ports/tool-capabilities.ts) 索引 `Read`、`Glob`、`Grep`、`Bash`、`RunCode` 与 `CallMcpTool`，包括错误日志。接入[持久化后端](storage-and-durability.zh-CN.md#cas-blob-存储与产物句柄)后，[`ReadToolResult`](../../packages/coding-agent/src/tools/context/read-tool-result.ts) 可在重启后找回留存文本。上游已丢弃或脱敏的字节无法找回。

[`prepareTurnInput`](../../packages/coding-agent/src/context/pipeline/prepare-turn-input.ts) 在不改写持久化会话历史的前提下，按 4 阶段工作视图流水线将已接纳历史投影为一次服务商请求（记录协议轨迹枚举 `'fold_context'`、`'superseded_snip'`、`'sawtooth_phase1'` 与 `'sawtooth_phase2'`）：

1. **摄取、按调用 ID 折叠与空闲 TTL**（[`ingest-projection.ts`](../../packages/coding-agent/src/context/pipeline/ingest-projection.ts)、[`folding.ts`](../../packages/coding-agent/src/context/pipeline/folding.ts)）：对可索引观察应用 32 KiB 上限、合并后续重复项、将活跃的按调用 ID [`FoldContext`](../../packages/coding-agent/src/tools/context/fold-context-tool.ts) 覆盖（摘要及已知片段键或显式调用 ID；键未知且未指定 ID 时返回可用片段；轨迹枚举 `'fold_context'`）投影到副本同时保持工具调用/结果配对与原始日志可查，并在缓存过期后缩短旧证据（短、长缓存空闲阈值分别为 5.5 和 55 分钟）。[缩短结果](../../packages/coding-agent/src/context/pipeline/rendering/tool-shortener.ts)依次尝试专用预览、[结构化 JSON](../../packages/coding-agent/src/context/pipeline/rendering/smart-crusher.ts) 与[日志或差异压缩](../../packages/coding-agent/src/context/pipeline/rendering/log-crusher.ts)，最后按 UTF-8 边界保留首尾；Bash 优先保留尾部错误信息。
2. **过期探索裁剪**（[`snip.ts`](../../packages/coding-agent/src/context/pipeline/snip.ts)）在显式请求、缓存过期或超出预算时执行一次，将已被取代的读取和搜索结果换成回执（`'superseded_snip'`）。搜索选项须一致，包括分页和过滤条件。即使摄取阶段缩短了内容，句柄和回放决定仍以留存的原始结果为准，节省的 Token 则按当前预览计算。
3. **预算回收与写入归档**（[`prepare-turn-input.ts`](../../packages/coding-agent/src/context/pipeline/prepare-turn-input.ts)）保护折叠摘要和裁剪回执。若仍超出预算，两轮[锯齿回收](../../packages/coding-agent/src/context/pipeline/eviction.ts)缩短其他结果，目标分别为预算的 75% 和 85%（`'sawtooth_phase1'` 和 `'sawtooth_phase2'`）。如有需要，[写入归档](../../packages/coding-agent/src/context/pipeline/write-archival.ts)将成功写入的参数替换为句柄，重新计量请求并保留已生成的工具结果。
4. **Responses 锚点清洗**（[`prepare-turn-input.ts`](../../packages/coding-agent/src/context/pipeline/prepare-turn-input.ts)、[`replay-anchors.ts`](../../packages/coding-agent/src/context/replay-anchors.ts)）：`ReplayAnchors` 作为失效 Responses `responseId` 锚点的唯一归属者，在先前投影内容发生变化时使不兼容的 Responses 续接 ID 失效。[会话重置](../../packages/coding-agent/src/runtime/session/runtime.ts)在压缩时清除临时投影状态，最多可保留 16 个关键句柄。

### RunCode 与子代理上下文

[系统提示词](../../packages/coding-agent/src/context/prompt/system-prompt.ts)会收到[代码模式配置](tools-skills-mcp.zh-CN.md#runcode)及可用的 MCP 与子代理能力。嵌套读取将记忆提示送入[独立通道](../../packages/coding-agent/src/runtime/tools/memory-hints.ts)，程序可直接消费结构化结果。[可折叠片段](../../packages/coding-agent/src/context/pipeline/folding.ts)排除带有 `mutatedWorkspace` 标记的 `RunCode` 结果。投影记录器可在 `pipeline.wireNotes` 中报告 RPC、重放、阻止次数及预计节省的 Token。

[子代理压缩](../../packages/coding-agent/src/agents/orchestration/policies/compaction.ts)独立运行。默认情况下，当子代理输入超过预算的 85% 且至少还剩三步时，可尝试生成摘要。压缩保留开头的系统消息和近期成对的工具交互，连续失败两次后暂停尝试。

## 压缩与知识分级治理

[压缩器](../../packages/coding-agent/src/runtime/compaction/compactor.ts)将符合条件的历史整理为有界摘要。[自动准入](../../packages/coding-agent/src/runtime/compaction/automatic.ts)决定何时尝试。桌面提交条件见[存储与恢复](storage-and-durability.zh-CN.md#会话日志与工具账本)。

### 安全切点与尾部回合保留规则

- [`findSafeCutPoint`](../../packages/coding-agent/src/context/compaction/cut-point.ts) 确保保留后缀不以工具结果开头。优先向后查找，若只剩工具结果则回退。切点位于回合内时会单独返回回合前缀。
- 默认情况下，当最新已完成回合不超过 8,000 个估算 Token 且剩余预算还能容纳摘要时，`SessionCompactor.selectSource` 会尝试保留该回合。

当下一步的预计输入仍超出预算、存在工具历史且没有待结算工具时，[回合内压缩控制器](../../packages/coding-agent/src/runtime/compaction/mid-turn.ts)可在回合中尝试一次摘要。先尝试保留近期后缀，必要时只保留尾部用户引导并总结已结算步骤。提交前再次检查工具状态。持久化检查点只推进到新覆盖的已完成边界。如果输入仍超限，停止发送请求。

### 5 类 TypeCompact 知识分级与确定性结构区块

[`extractTypedConstraints`](../../packages/coding-agent/src/context/compaction/constraint-triage.ts) 将真实用户表述划分为 5 个优先级层级：

`constraint (5) > procedural (4) > preference (3) > belief (2) > episodic (1)`

- **疑问句过滤**：`isInterrogativeClause` 过滤以 `?`/`？` 结尾或以中英文疑问词开头的子句，防止诊断性提问污染钉选约束。
- **来源隔离与防标签伪造**：仅从真实 `role: 'user'` 回合及已验真的 `Historical conversation checkpoint:` / `<session-constraints>` 重放载荷中提取；忽略归因/合成用户消息；剥离 Markdown 代码围栏与原始 `<pinned-constraints>` / `<session-constraints>` 标签；对显式 `correction:` / `更正:` 语句执行 `unsafeKnowledgeReason` 安全校验。
- **非 FIFO 优先级裁剪**：在 `MAX_PINNED_CONSTRAINTS = 12`、`MAX_PINNED_CONSTRAINT_CHARS = 1,600`、`MAX_SINGLE_CONSTRAINT_CHARS = 240` 上限内，`trimTypedConstraintsByPriority` 优先淘汰**最低优先级类别**中最早的条目，确保硬性 `constraint` 规则绝不会被后来的流程性或软性说明按 FIFO 挤出。
- **确定性结构化 XML 区块**：
  - `<pinned-constraints>`：汇聚 `constraint`、`procedural` 层级与活跃的 `session_constraints` 行。
  - `<read-files>` / `<modified-files>`：从无错 `Read`/`Write`/`Edit` 调用提取（已修改路径从只读列表中剔除）。
  - `<eviction-landmarks>`（`<= 16` 条、每条 `<= 220` 字符）：索引已归档写入参数、`>= 4 KiB` 工具输出、错误、搜索以及 `[handle=<24-hex>]` 指针，供压缩后 `ReadToolResult` 按需回查。
  - `<verified-dead-ends>`（`<= 8` 条、每条 `<= 220` 字符）：索引已证实的工具失败与非零退出 `Bash` 命令，避免压缩后重复尝试已证伪路径。
  - 既有 XML 区块只允许从已验真的 `Historical conversation checkpoint:` 重放载荷继承，绝不采信普通文本或工具输出中的伪造标签。

### 协议感知缓存重建 ROI 门控与熔断器

自动压缩会权衡预期节省量与重建热前缀的成本。下表列出运行时估算比例，实际费用可能有所不同。

| 服务商 / `cacheRetention` | `resolveCacheWriteReadRatio` | 计费倍率依据 |
| --- | --- | --- |
| `anthropic-compatible`（`short` / 默认） | `12.5` | `1.25x` 写 / `0.1x` 读 |
| `anthropic-compatible`（`long`） | `20.0` | `2.0x` 写 / `0.1x` 读 |
| `openai-responses` / `openai-compatible` | `2.0` | `1.0x` 写 / `0.5x` 读 |
| `ollama` / `'none'` / 未知 | `1.0` | 无缓存写入溢价 |

- **尾部步数守卫**：当 `remainingSteps <= 2`（`MIN_COMPACTION_ROI_REMAINING_STEPS = 2`）时，`evaluateCompactionEconomics` 返回 `worthCompacting: false`（`tail_of_run`），避免负收益软压缩。
- 已知剩余步数时，[软阈值压缩](../../packages/coding-agent/src/context/compaction/economics.ts)要求 `remainingSteps * estimatedEvictedTokens >= cacheWriteReadRatio * estimatedPostCompactPrefixTokens`。仅将可压缩历史减去替代摘要算作节省量。固定前缀与保留后缀仍占用窗口。
- 使用 `effectiveTokens = max(estimatedTokens, max(0, lastReportedInputTokens - reclaimedObservationTokens))` 计入供应商上次报告后释放的空间。
- 若 `effectiveTokens > windowLimit`，仅因缓存收益为负不会阻止压缩尝试，仍需检查可用来源、策略及熔断状态。
- **3 次失败熔断器**：`SessionCompactor` 按会话记录连续自动压缩失败次数（`MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES = 3`，最多追踪 `1,024` 个会话）。熔断打开后暂停自动重试 LLM 摘要并退回观察裁剪，直至用户手动 `/compact` 成功或会话重置。

### 摘要生成、优先级组装、确定性校验与持久化合并

[编号更正](../../packages/coding-agent/src/context/compaction/identifier-corrections.ts)处理用户明确更正的已识别字段及短编号。摘要器在两条路径开始前仅遮蔽输入副本中已失效的声明，并在分批之间检查生成的摘要。更正一个字段不会全局改写路径、工具结果或待确认的操作。原消息和存储记录保持不变。自由表述或含义不明确的更正仍依赖模型判断。

[冷批次规划器](../../packages/coding-agent/src/context/compaction/summary-input-plan.ts)按缩减前的内容检查 8 MiB 来源限制。完整记录中的相邻重复助手语句和工具输出行，可按顺序表示为原文和 `{ text, count }`。相同工具返回完全相同的大段成功结果时，后续记录可按从 1 开始的 JSONL 记录序号和调用 ID 引用本批首份完整结果，保留各次调用的身份。重试时重新建立批内引用，分片仍使用原文和 UTF-16 偏移。该编码不会改写用户消息、工具参数、持久历史或热缓存前缀。

`generateCompactionSummary`（[`summarizer.ts`](../../packages/coding-agent/src/context/compaction/summarizer.ts)）在 `DEFAULT_MAX_SUMMARY_CHARS = 20,000` 上限下具备双执行路径：

1. **热缓存快速路径**：当存在 `hotCacheContext`（同一模型、无自定义指令、`cacheRetention !== 'none'`）且序列化大小 `<= 1 MiB`（`MAX_HOT_CACHE_INPUT_BYTES`）、token 数 `<= min(128,000, modelInputBudget)`（`DEFAULT_HOT_CACHE_MAX_INPUT_TOKENS`）时，在热前缀尾部追加仅输出文本的压缩指令（`toolChoice: 'none'`）。剥离 `<analysis>` 草稿并解包 `<summary>`。
2. **冷 JSONL 分批回退**：热路径不适用或发生可恢复的溢出/拒绝时，`SummaryInputPlan`（[`summary-input-plan.ts`](../../packages/coding-agent/src/context/compaction/summary-input-plan.ts)，总源上限 `8 MiB` `MAX_SUMMARY_SOURCE_BYTES`；单请求 `1 MiB` 封包上限 `MAX_SUMMARY_INPUT_BYTES` 位于 [`summary-envelope.ts`](../../packages/coding-agent/src/context/compaction/summary-envelope.ts)）按 `min(32,000, modelInputBudget)` token（`SUMMARY_INPUT_BUDGET_TOKENS`）顺序切分 JSONL 批次，尽量保持工具调用与结果同批，超长分片以 UTF-16 `fragment` 偏移切片。遇到 `context_overflow` 最多重试 `4` 次（`MAX_OVERFLOW_RETRIES`），每次仅将证据配额减半，总请求数上限 `64` 次（`MAX_SUMMARY_REQUESTS`）。

- **优先级组装（`assembleBoundedCompactionSummary`）**：在 `maxSummaryChars` 内严格按序预留：（1）`<pinned-constraints>`；（2）最新 `<checkpoint-facts>`；（3）`<read-files>` / `<modified-files>`（预算紧张时退化为仅保留 `<modified-files>`）；（4）最新 `<verified-dead-ends>`；（5）最新 `<eviction-landmarks>`；（6）剩余字符分配给模型摘要正文，并设收敛守卫（当 `sourceChars >= 4,000` 且正文膨胀超过源长时，钳位至 `floor(sourceChars * 0.9)`）。
- **确定性校验与修复**：在构造阶段即通过 `stripAllStructuralTags` 剥离模型自行输出的所有保留 XML 区块（从根源防御伪造的 `<read-files>` / `<modified-files>` 或篡改元数据），再由 `assembleBoundedCompactionSummary` 确定性重新注入从工具历史提取的已验真结构区块。随后 `validateCompactionSummary` 检查 **4 类违规**——`empty_summary`、`missing_constraint`、`missing_modified_file` 与 `false_pass_claim`（与 `extractUnresolvedFailedChecks` 提取的未解决失败验证命令矛盾）。发现 `false_pass_claim` 时，`scrubFalsePassClaims` 确定性删除虚假通过子句并附加明确的未解决失败提示后重新组装校验；剩余致命违规以 `TextGenerationRejected` 拒绝，历史保持不变。
- 压缩器会复核来源及模型配置。接受摘要后尽力保存新提取的约束，不可信会话跳过此步骤。压缩保留[会话污点标志](tools-skills-mcp.zh-CN.md#lethal-trifecta-安全护栏)。

## 混合 BM25 检索

[混合排序器](../../packages/coding-agent/src/knowledge/search/hybrid-bm25.ts)用于技能建议、`SearchSkills` 和 `SearchMcpTools`。它拆分标识符、规范化 Unicode、提取英文词干并索引相邻汉字，并与[记忆排序器](../../packages/coding-agent/src/knowledge/memory/recall/ranking.ts)共用 [`text-primitives.ts`](../../packages/coding-agent/src/knowledge/search/text-primitives.ts) 中的文本规整、汉字提取、一次编辑模糊匹配、BM25 与邻近度原语。精确标识符和相邻正向词获得加权。仅出现在排除字段中的词会受到惩罚。足够长的 ASCII 词允许一次编辑距离。`abstained` 表示证据不足或缺失，`corpusMissing` 表示语料中没有匹配词，`disambiguationHints` 可指向相关条目。

## 双时态 MVCC 记忆

[`@mico/protocol`](../../packages/protocol/src/knowledge/memory.ts) 定义记忆类型、限制和分类规则，[`@mico/protocol/schemas`](../../packages/protocol/src/knowledge/memory.schema.ts) 校验输入。`resolveMemoryPolicy` 使用 `category` 补全缺失的 `knowledgeClass` 和 `enforcement`，并结合置顶与否定状态确定召回优先级和分组。提示词投影、设置页预览和上下文诊断共用 `MemoryRecallSummarySchema`。诊断也使用 `resolveMemoryPolicy`，仅统计显式给出的 `driftState`。[记忆模块](../../packages/coding-agent/src/knowledge/memory/)负责写入治理、证据校验、排序、预算分配与提示词投影，[步骤记忆引用](../../packages/coding-agent/src/runtime/step/memory-reference.ts)负责按尝试冻结引用。桌面适配器通过 [`@mico/coding-agent/knowledge`](../../packages/coding-agent/src/knowledge.ts) 复用这些功能，无需加载回合运行时。

[`Memories`](../../src/main/ai/memory/memories.ts) 负责管理 [SQLite 存储](../../src/main/data/memory/migrations.ts)与桌面设置 IPC（[`manage-dispatcher.ts`](../../src/main/ai/memory/ipc/manage-dispatcher.ts)、[`ipc-mappers.ts`](../../src/main/ai/memory/ipc/mappers.ts)）。[版本查询](../../src/main/ai/memory/store/repository.ts)区分事实生效时间和宿主记录时间。[回合快照](../../src/main/ai/memory/recall/context-snapshot.ts)固定提交序号并包含本回合自己的后续写入。对同一条目，本回合最后一次写入覆盖快照，即使中间有其他写入者。删除也会隐藏快照中的旧版。`asOf` 重建历史视图，回滚则追加新版本。

### 写入治理、防投毒与防伪造

[`governance.ts`](../../packages/coding-agent/src/knowledge/memory/governance.ts) 校验作用域、用户原文、版本和删除墓碑。`assertSafeMemoryWrite` 结合[单层解码](../../packages/coding-agent/src/governance/security/secret-safety-view.ts)、[凭证检测](../../packages/coding-agent/src/governance/security/secret-redactor.ts)与[共享知识规则](../../packages/protocol/src/knowledge/safety.ts)，检查原始和解码后的文本。宿主标记来源和污点，[`MemoryToolRememberInputSchema`](../../packages/protocol/src/knowledge/memory.schema.ts) 允许助手提供工作区证据路径。文件哈希、来源和污点均由宿主提供。

`untrusted_context` 不能写入 `hard_guardrail` 或 `pinned` 记忆。[写入事务](../../src/main/ai/memory/store/mutations.ts)会按当前数据库中的条目复核最终生效的属性，涵盖更新或重建时继承的置顶状态。删除会保留历史、写入墓碑，并列出仍然有效的相关键供复核。

### 非对称 FTS5 预过滤、TypeRetrieve 4 槽预算与 `taskPhase` 路由

超过 64 条活跃记录时，搜索可使用 SQLite [FTS5 预过滤](../../src/main/ai/memory/store/fts.ts)。索引只覆盖当前版本。历史快照或其他回合的并发写入需要按快照可见性读取，避免遗漏旧版本。

[主动搜索](../../packages/coding-agent/src/knowledge/memory/recall/search.ts)和[自动召回](../../packages/coding-agent/src/knowledge/memory/recall/selection.ts)共用[查询解析、字段匹配和 BM25 评分](../../packages/coding-agent/src/knowledge/memory/recall/ranking.ts)。主动搜索匹配键、摘要与正文。它在初始候选集上统计词频并评分，再校验命中项的证据，用漂移权重调整分数、应用匹配阈值并排序。警告在评分后附加。`abstained` 表示没有合格的记录，`corpusMissing` 列出所有候选均未命中的词。自动召回按任务阶段筛选，以键和摘要匹配主题。同键时项目版本优先，与输入顺序无关。

[`packRecallSummaries`](../../packages/coding-agent/src/knowledge/memory/recall/packing.ts) 将 [`projection.ts`](../../packages/coding-agent/src/knowledge/memory/projection.ts) 生成的 JSONL 摘要（将 `<` 转义为 `\u003c`）装入 8 KiB 预算。

1. 固定记录和硬性护栏享有 2,560 字节（2.5 KiB）的 Slot 0 专用预算。
2. 其次加入显式提及的主题键。
3. 偏好与策略为待加入的 Slot 3 主题预留 1,536 字节（1.5 KiB）。有主题时，相同措辞和信任条件下的重复背景风格偏好最多保留六条。显式点名、相关、有条件或带证据的偏好不受此采样限制。
4. 按排名加入相关主题，剩余空间可回填之前暂缓的偏好。

[任务阶段](../../packages/coding-agent/src/runtime/step/ring-assembly.ts)影响未点名的主题。显式请求的主题键可跳过下面的阶段筛选。已否定的条目仅在验证阶段有资格加入。

- `focused_execution` 跳过经历类主题和缺少证据的信念。
- `verification` 跳过经历类主题和未点名的软性风格偏好，可提示已否定的方案以免重复尝试。
- `planning_or_qa` 考虑所有主题类别。

### 6 态代码证据校验与编辑前路径绑定提示

[写入解析](../../packages/coding-agent/src/knowledge/memory/evidence/resolve.ts)与[读取校验](../../packages/coding-agent/src/knowledge/memory/evidence/verify.ts)共用[文件访问和有界 LRU 缓存](../../packages/coding-agent/src/knowledge/memory/evidence/filesystem.ts)，只处理工作区内不超过 1 MiB 的项目证据。绑定符号时记录[标准化词元哈希](../../packages/coding-agent/src/knowledge/memory/evidence/tokens.ts)，后续保存保留原始证据。判定符号重命名需要这份已保存的哈希，`sourceQuote` 只用于追溯来源。[记忆治理](../../packages/coding-agent/src/knowledge/memory/governance.ts)定义以下六种状态的严重程度和排序权重（`driftRankingMultiplier`）。

| `driftState` | 判定条件 | 排序 / 自动召回影响 |
| --- | --- | --- |
| `unverified` | 无可用工作区 `cwd` | `1.0x` |
| `fresh` | 整文件 SHA-256 命中，或符号 `snippetSha256` / 去注释空白后的 `normalizedTokenSha` 命中 | `1.0x`（格式化与注释改动保持 `fresh`） |
| `moved` | 原符号名缺失，同文件中恰有一个顶层符号匹配 `normalizedTokenSha` | `1.0x`，提供 `resolvedFilePath`、`resolvedSymbol` 与 `(code moved: ...)` 标注 |
| `changed` | 文件内容变更或同名符号的规整词元哈希变更 | `0.5x` 降权 + `[Stale memory: ...]` 横幅 |
| `unresolved` | 存在 `>= 2` 个歧义迁移候选符号 | `0.5x` 降权 + `[Stale memory: ...]` 横幅 |
| `missing` | 无法在工作区内安全读取证据文件，或未找到匹配符号 | 搜索权重 `0.2x`。自动召回仅保留置顶、硬性护栏或显式点名的条目 |

[上下文诊断](../../packages/coding-agent/src/context/diagnostics/part-preview.ts)按证据状态统计漂移。`verificationState` 描述知识结论，`driftState` 描述代码证据。缺少证据和漂移信号的记忆仍计入召回总数，不计入漂移统计。

- **路径绑定提示**。[轮次上下文](../../packages/coding-agent/src/runtime/tools/memory-hints.ts)在读取文件时查询最多三条经漂移检查并按 `compareFileLookupPriority` 排序的项目候选，编辑或写入时也会补查。每个会话按路径去重，最多输出两条由 [`projection.ts`](../../packages/coding-agent/src/knowledge/memory/projection.ts) 的 `formatFileMemoryHint` 格式化且经转义的提示（每条不超过 1 KiB），携带键、版本及信任标识。文件已改变、缺失或定位有歧义时，只提示复核，不复述旧规则。

### 记忆来源与复核

- **保存。** 用户偏好可跨项目使用，项目规则只在对应工作区生效。你批准保存后，Mico 会关联原始消息。模型提供的引文必须与原话逐字匹配。
- **召回。** 每轮对话按需选取摘要，保留适用条件和例外。优先规则过长时，Mico 会提示模型查阅完整记录。[SearchMemory](../../packages/coding-agent/src/tools/knowledge/memory-tools.ts) 不返回引文字段和会话标识。
- **复核。** 在 **Settings → Memory** 编辑记忆，点击 **View original message** 可查看仍可访问的脱敏原文片段。恢复旧版本会保留后续修改记录。忘记一条记忆后，新对话不再召回它，已有聊天仍保留。

## PlanFence 任务交接

[任务交接](../../packages/coding-agent/src/tools/tasks/task-progress-tool.ts)把保存的进度绑定到文件、符号、Git HEAD 和记忆版本。字段限制见[协议模式](../../packages/protocol/src/planning/task-progress.schema.ts)。[PlanFence](../../packages/coding-agent/src/runtime/guards/plan-fence-gate.ts) 在两个时点检查依赖。

1. 准入时检查文件元数据，并异步深入[检查文件、符号和记忆](../../packages/coding-agent/src/tools/tasks/dependencies.ts)。存在待办或阻塞项且有剩余空间时可加入交接提醒。`ReadTaskProgress` 显式返回变化。
2. 在 `Edit`、`Write`、`ApplyEditPlan`、非只读 MCP 调用以及只读和验证以外的 Shell 命令执行前，[操作前检查](../../packages/coding-agent/src/runtime/guards/plan-fence.ts)可阻止基于过期依赖的操作。再次通过 `RecordTaskProgress` 刷新计划后，若依赖再次变化，则需要确认。已记录且哈希匹配的自身修改会被计入判断。
