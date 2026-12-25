# 上下文组装、观察生命周期、压缩与双时态记忆

[English](context-and-memory.md) · [架构总览](README.zh-CN.md) · [会话运行时](session-runtime.zh-CN.md) · [存储与持久化](storage-and-durability.zh-CN.md) · [工具、技能与 MCP](tools-skills-mcp.zh-CN.md) · [形式化验证](evaluation-and-verification.zh-CN.md) · [ADR-005](../adr/005-prefix-immutable-context.md) · [ADR-008](../adr/008-hybrid-retrieval-and-context-folding.md)

本文档是 Mico 上下文与记忆子系统的单一权威架构参考，完整覆盖：面向 KV-Cache 稳定性的提示词封装、输入预算估算与校准、不篡改持久化日志的工具观察老化与折叠、基于缓存重建经济学的安全压缩、零依赖混合 BM25 检索、具备 6 态代码证据校验的双时态 MVCC 记忆库，以及抵御工作区与记忆漂移的 PlanFence 任务交接。

```mermaid
flowchart TD
  R1["Ring-1 静态前缀 (System + AGENTS.md + L0 MCP/Skill 能力地图)"] --> QC["隔离的 session-constraints (位于历史检查点包装之外)"]
  QC --> HIST["回合历史 + 第 1 步锁存动态引用 + 尾部锁存子目录指导"]
  HIST --> S1["阶段 1: 32 KiB 摄取上限、前向去重、空闲 TTL 清扫 (5.5m / 55m)"]
  S1 --> S2["阶段 2: 锯齿驱逐 (Phase 1 75% 五轮优先级、Phase 2 85% + Write 归档)"]
  S2 --> S3["阶段 3: 零 LLM snipSupersededExplorations (回合中 >=85% / 空闲 / 超预算)"]
  S3 --> S4["阶段 4: 模型主动 FoldContext 覆盖层 (持久化至 context_folds)"]
  S4 --> ANCHOR["OpenAI Responses 锚点清理 + ResearchForkContext 快照"]
  ANCHOR --> METER["瞬态尾部 Runtime meter (>=60% 步数或 >=70% 预算)"]
  METER --> DISPATCH["模型请求分发 + EMA 校准 (alpha 0.3, 限幅 0.6..1.8)"]
  DISPATCH --> COMPACT["ROI 门控安全切点压缩 (热缓存 128K -> 冷 JSONL 32K 分批)"]
  MEM["双时态 MVCC memory.db + FTS5 + 6 态证据漂移校验"] --> HIST
  PF["PlanFence RecordTaskProgress / ReadTaskProgress (文件、符号、git HEAD、记忆版本)"] --> HIST
```

## 提示词封装与前缀稳定性

Mico 确保从 Token 0 到 `User1` 的字节序列在跨回合与跨步请求中保持完全一致，从而维持模型服务商的提示词缓存命中率（见 [ADR-005](../adr/005-prefix-immutable-context.md)）。上下文组装实现在 [`system-prompt.ts`](../../packages/coding-agent/src/prompt/system-prompt.ts)、[`agent-instructions.ts`](../../packages/coding-agent/src/prompt/agent-instructions.ts)、[`project-guidance.ts`](../../packages/coding-agent/src/workspace/project-guidance.ts)、[`provider-messages.ts`](../../packages/coding-agent/src/context/provider-messages.ts)、[`optional-input.ts`](../../packages/coding-agent/src/context/optional-input.ts) 与 [`context.ts`](../../packages/coding-agent/src/runtime/turn/context.ts)。

### 系统提示词预设

`buildSystemPrompt` 支持三种 `PromptPreset`（`'minimal' | 'frontier' | 'standard'`），并按 `priority` 排序合并扩展提供的 `customSections`：

| 预设 | 组成内容 | 适用场景 |
| --- | --- | --- |
| `'standard'`（默认） | 身份与工作区、`EVIDENCE_POLICY`、`WORKING_METHOD_POLICY`、`RECOVERY_POLICY`、已声明工具清单，以及按需附加的 `MCP_POLICY`、`SKILLS_POLICY`、`MEMORY_POLICY` | 常规桌面端与工作区编码任务 |
| `'frontier'` | 精简运行时契约、工作区 / JumpTable / 计量器说明，以及单行已声明工具摘要 | 需要更低提示词开销的前沿模型 |
| `'minimal'` | 精简身份、工具摘要与去重后的最小核心准则 | 无头运行与受限测试 Harness |

当 `cacheRetention !== 'none'` 时，即使某一步不允许调用工具，运行时仍会将工具定义固定在 Token 0，并通过发送 `toolChoice: 'none'` 替代移除 `request.tools`。

### Ring-1 静态工作区上下文

在 `system` 消息之后、`history[0]`（`User1`）之前，`captureTurnContext` 通过 `buildAttributedContextMessages` 锚定不可变的 Ring-1 归因上下文：

- **根目录项目指导**（优先级：`AGENTS.override.md` → `AGENTS.md` → `CLAUDE.md`）：通过 `readContainedGuidanceFile` 读取（`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`、规范路径边界校验与 TOCTOU 二次路径校验）。硬上限为 `64 KiB`（`MAX_INSTRUCTION_BYTES`）；超过 `32 KiB`（`RECOMMENDED_GUIDANCE_MAX_BYTES`）时会在 `ContextMeasurement.guidanceDiagnostics` 中上报字节数与超限标志（`rootBytes`、`recommendedMaxBytes`、`exceedsRecommendedBytes`）而不泄露文件内容。始终以 `role: 'user'` 归因上下文（`Context for the current user request; does not replace that request.`）包裹，绝不提升为 `system` 权限。
- **L0 `mcpServerMap`**：由 `buildL0McpServerMap`（[`mcp-tools.ts`](../../packages/coding-agent/src/tools/mcp-tools.ts)）生成并经 `formatMcpServerMapContext` 截断在 `MAX_MCP_SERVER_MAP_BYTES = 1,536` 字节（1.5 KiB）以内。瞬时 MCP 目录加载失败被排除在 Ring-1 之外，仅放入回合级 `dynamicExtras`，避免破坏缓存前缀。
- **L0 `SkillCatalog` 领域地图**：`skillDiscovery`（[`agent-instructions.ts`](../../packages/coding-agent/src/prompt/agent-instructions.ts)）在 `MAX_CATALOG_BYTES = 4,096` 字节（4 KiB）内调用 `buildL0SkillDomainMap`（[`skills/snapshot.ts`](../../packages/coding-agent/src/skills/snapshot.ts)）。若仅项目技能描述就超过 4 KiB，则回退为公平注水式的紧凑 L0 领域聚类图（`MAX_L0_CLUSTER_BYTES = 1,024` 字节 / 1 KiB）。第 1 步在预算允许时将其准入到 `prefixEnd` 处的 `staticExtras`。
- **项目引用信息**：可选的静态宿主引用（`getProjectReferences`）紧随其后置于 `staticWorkspaceContext`。

### 会话约束隔离区

为抵御跨压缩轮次的治理衰减（Governance Decay），有效的用户约束绝不会混在 `"Historical conversation checkpoint: ... may be incomplete or stale"` 的历史参考包装内：

- `toProviderCheckpointContext`（[`provider-messages.ts`](../../packages/coding-agent/src/context/provider-messages.ts)）将有效约束（直接传入或从 `<pinned-constraints>` 解析）放入历史检查点包装**之外**的独立 `<session-constraints>` 文本分片。
- 来自 `session_constraints` 表的持久化活跃约束（见[存储与持久化](storage-and-durability.zh-CN.md)）紧跟在 `staticExtras` 之后、对话历史之前，作为独立的 `<session-constraints>` `user` 消息注入。

### 懒加载子目录指导与第 1 步锁存动态引用

- **懒加载子目录 `AGENTS.md` 与前端 `DESIGN.md`**：`FileActivity.observe`（[`file-activity.ts`](../../packages/coding-agent/src/workspace/file-activity.ts)）在 `Read`、`Write` 或 `Edit` 成功后调用 `loadScopedGuidanceForPath`。子目录 `AGENTS.override.md` / `AGENTS.md` / `CLAUDE.md`（排除已固定在 Ring-1 的根目录）单文件上限 `16 KiB`（`MAX_SCOPED_GUIDANCE_BYTES`）。接触前端文件扩展名（`.tsx`、`.jsx`、`.css`、`.scss`、`.sass`、`.less`、`.vue`、`.svelte`）时，还会从根目录与最近子目录的 `DESIGN.md` 提取 YAML frontmatter 与设计令牌摘要，上限 `4 KiB`（`MAX_DESIGN_GUIDANCE_BYTES`）。新发现的条目在 `SessionTurnState.loadedScopedGuidanceKeys` 中按会话去重，并通过 `resolveSafeGuidanceSlot(history, history.length)` 锁存至历史尾部的安全槽位——绝不会插在 `assistant` 工具调用消息与其配对的 `tool` 结果消息之间，也不会改写先前的前缀索引（`0..k`）。
- **第 1 步于 `turnContextEnd` 锁存动态引用**：`admitReferences` 在每次回合尝试的第 1 步于 `boundary = turnContextEnd + contextMessages.length` 处执行一次。空闲预算分配优先级依次为：（1）`prefixEnd` 处的 L0 技能目录；（2）`turnStart` 处的 PlanFence `handoff`；（3）当 `toolsAllowed` 时，通过混合 BM25 筛选的技能建议（`MAX_SUGGESTION_BYTES = 2,048`，前 3 条匹配），在消息顺序上以 `unshift` 置于 `handoff` 之前。召回记忆（`captureMemoryReference().forAttempt()`）在首次投影时冻结，并在重放时通过 `currentMemoryReference` 过滤已被回合内 `RememberMemory` / `ForgetMemory` 回执覆盖的旧版本（[`reference.ts`](../../packages/coding-agent/src/memory/reference.ts)）。

### 瞬态尾部运行时计量器

`appendRuntimeMeter`（[`optional-input.ts`](../../packages/coding-agent/src/context/optional-input.ts)）在捕获 `ReplayAnchors` 与 `ResearchForkContext` **之后**，向发出的请求尾部追加一条瞬态 `[Runtime meter: ...]` `user` 消息，确保它既不落盘进历史，也不会泄漏到派生研究子任务中：

| 触发阈值 | 常量 | 行为 |
| --- | --- | --- |
| `step / maxSteps >= 60%` | `RUNTIME_METER_STEP_RATIO = 0.6` | 输出步数进度、已耗时、估算/预算 token、缓存命中率及未验证修改文件数 |
| `estimated / budget >= 70%` | `RUNTIME_METER_BUDGET_RATIO = 0.7` | 输出计量器（冷启动第 1 步且无助手/工具历史时抑制，以保持与热缓存摘要前缀一致） |
| `estimated / budget >= 75%` | `RUNTIME_METER_FOLD_HINT_RATIO = 0.75` | 附加温和提示，建议对已完成探索区间调用 `FoldContext` |
| `estimated / budget >= 90%` | `RUNTIME_METER_STRONG_FOLD_RATIO = 0.9` | 附加高优先级提示，强烈建议调用 `FoldContext` 或触发压缩 |

## 输入预算与校准

预算计算、近似 token 估算、基于服务商上报用量的 EMA 校准与瀑布式分桶归因定义于 [`context-budget.ts`](../../packages/coding-agent/src/contracts/context-budget.ts)、[`context-measurement.ts`](../../packages/coding-agent/src/contracts/context-measurement.ts)、[`model-profile.ts`](../../packages/coding-agent/src/models/model-profile.ts)、[`context-estimator.ts`](../../packages/coding-agent/src/context/context-estimator.ts) 与 [`admission.ts`](../../packages/coding-agent/src/runtime/turn/admission.ts)。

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

- **版本化 Unicode 启发式**（`policyId: 'unicode-heuristic-v1'`）：`estimateTextTokens(text)` 统计 ASCII（`<= 0x7f`）与非 ASCII（`> 0x7f`）码点，按 `Math.ceil(ascii / 4 + nonAscii)` 估算。它仅代表应用可见投影的近似值，绝不冒充服务商精确分词。工具 JSON Schema 采用迭代遍历，最多访问 `MAX_SCHEMA_NODES = 100,000` 个节点（超限时置 `schemaTruncated: true`），在工具总数 `<= 128` 时附带逐工具估算明细。
- **服务商上报 EMA 校准**：每步模型响应结束后，[`executor.ts`](../../packages/coding-agent/src/runtime/turn/executor.ts) 无条件调用 `context.recordStepUsage(usage)`，将 `inputTokens + cachedInputTokens + cacheWriteTokens` 求和并通过 `updateTokenCalibration` 更新 `SessionTurnState.usageCalibration`：
  - `observedRatio = clamp(reportedInputTokens / estimatedInputTokens, 0.6, 1.8)`
  - 首个样本直接初始化 `factor = observedRatio`；后续样本按 `factor = clamp(prev * (1 - alpha) + observedRatio * alpha, 0.6, 1.8)` 迭代，默认 `alpha = 0.3`（`DEFAULT_TOKEN_CALIBRATION_ALPHA`，限幅于 `[0.05, 1]`）。
  - 同时记录 `cacheHitRate = cachedInputTokens / totalInputTokens`，并在新水位线落位后将 `lastReclaimedObservationTokens` 归零。

### 可加 8 桶 Token 归因

`ContextTokenBreakdownSchema` 在不向 IPC 暴露消息正文的前提下，将估算输入 token 精确归因至 8 个互斥分桶：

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

Mico 将原始工具输出持久化在提示词之外，同时在内存中渐进压缩工作视图（[`observations.ts`](../../packages/coding-agent/src/context/observations.ts)、[`provider-input.ts`](../../packages/coding-agent/src/context/provider-input.ts)、[`smart-crusher.ts`](../../packages/coding-agent/src/context/smart-crusher.ts)、[`log-crusher.ts`](../../packages/coding-agent/src/context/log-crusher.ts)、[`fold-context-tool.ts`](../../packages/coding-agent/src/tools/fold-context-tool.ts)、[`read-tool-result.ts`](../../packages/coding-agent/src/tools/read-tool-result.ts)）。

### 持久化 CAS 后端与句柄

- `TurnObservations` 封装会话级 `ObservationBackingStore`，由 `ArtifactHandleStore` + `CasBlobStore`（[`cas-blob-store.ts`](../../src/main/data/cas-blob-store.ts)）实现：包含 `blobs`（SHA-256 去重、超过 `2 KiB` 自动 gzip）、`artifact_handles`、`artifact_chunks`（按行对齐的约 `4 KiB` 分块）与 `artifact_chunks_fts`（FTS5 `unicode61`）。
- 每个被索引的观察分配确定性的 24 位十六进制句柄：`sha256(utf16le).slice(0, 24)`。
- `INDEXABLE_OBSERVATIONS` 涵盖 `Read`、`Glob`、`Grep`、`Bash`、`RunToolProgram` 与 `CallMcpTool`（脱敏后溢出的载荷经 `storeExternal` 写入），**且同样索引 `isError: true` 的错误日志**（`kind: 'tool_error'`），确保失败的测试/构建日志可经 `ReadToolResult` 精确回查并安全压缩。
- `ReadToolResult` 提供四种只读回查模式：UTF-16 `offset` / `limit` / `find` 分页（`MAX_PAGE_CHARS = 4,096`）、1-based `lineStart` / `lineEnd` 行切片（`MAX_LINE_SPAN = 400`）、`regex` 行正则匹配（`MAX_REGEX_MATCHES = 50`、`MAX_REGEX_OUTPUT_CHARS = 16,384`）以及跨会话产物的 FTS5 `query` 检索（`MAX_SEARCH_LIMIT = 20`）。

### 4 阶段上下文压力流水线

`prepareTurnInput` 在不篡改持久化日志表的前提下对工具历史执行四阶段投影：

| 阶段 | 触发条件 | 机制与阈值 |
| --- | --- | --- |
| **阶段 1：摄取、去重与空闲 TTL 清扫** | 每一步（`projectToolHistory`） | 确定性 `32 KiB` 摄取上限（`INGEST_OBSERVATION_BYTES`）；对超过 `512 B` 的重复句柄仅前向折叠后续副本至 `128 B`（`MIN_OBSERVATION_PREVIEW_BYTES`）；2 步热窗口（`HOT_WINDOW_STEPS = 2`）保护 `10–32 KiB` 观察（`HOT_OBSERVATION_MIN_BYTES = 10 KiB`）。热步期间绝不因老化就地改写旧前缀；仅当服务商缓存 TTL 过期（`SHORT_CACHE_TTL_MS = 5.5m`、`LONG_CACHE_TTL_MS = 55m`）时，将 `ageSteps >= 2` 的非最新批次观察收窄至 `512 B`，并归档旧的已结算 `Write`/`Edit` 参数（`> 512 B`）。 |
| **阶段 2：锯齿驱逐与写入归档** | `estimatedInputTokens > budget`（`fitObservations`） | **Phase 1** 将非最新批次观察批量清扫至预算的 `75%`（`SAWTOOTH_EVICTION_TARGET_RATIO = 0.75`），严格按 5 轮优先级：`cold` → `cold_error` → `hot_small` → `hot_large` → `hot_error`。**Phase 2** 按时间顺序二分搜索剩余观察，收窄至预算的 `85%`（`PHASE2_SAWTOOTH_TARGET_RATIO = 0.85`，下限 `128 B`，优先缩减非错误项再缩减最新批次错误）。若仍超预算，`observations.archiveWrites` 将已结算的 `Write`/`Edit` 参数替换为 `{ file_path, archivedArguments: "ReadToolResult handle=<24-hex>" }` 并重新投影以把腾出的空间还给近期证据。 |
| **阶段 3：零 LLM 剪枝（Snip）** | `idleTtlExpired`、超预算，或回合中达到 `>= 85%`（[`executor.ts`](../../packages/coding-agent/src/runtime/turn/executor.ts) 调用 `enableMidTurnSnip()`） | `snipSupersededExplorations` 将已被后续 `Write`/`Edit`、重复读取或重复搜索覆盖的较早无错 `Read`/`Glob`/`Grep` 输出折叠为携带 CAS 句柄的单行回执，并通过 `latchSnip` 单调锁存。 |
| **阶段 4：模型主动 `FoldContext`** | 模型调用 `FoldContext` | 接收 `spanKey`（`<= 128` 字符）、`gist`（`<= 2,048` 字符）与可选 `coveredToolCallIds`（`<= 128` 个 ID），将活跃折叠层持久化至 `context_folds`（[`migrations.ts`](../../src/main/data/sessions/migrations.ts)）而不修改历史日志。通过 `applyMessageRangeFolds`（保持助手调用与工具结果成对）或按调用 ID 匹配投影，同时索引原始输出供 `ReadToolResult` 回查。 |

### 确定性压缩链

当 `shortenToolResult` 将观察缩减到 `budget` 字节时（在 `pagePreview`、`searchPreview`、`researchPreview` 等专用预览之后），按序执行零 LLM 确定性压缩链：

1. **结构化 JSON（`crushStructuredJsonObservation`，`>= 64 B`）**：依次尝试 6 档渐进式 `CRUSH_PROFILES`，保证输出为合法 JSON，保留对象键、标量值、高熵短标识符（`<= 96` 字符：UUID、十六进制哈希、路径/URL、错误码或 Shannon 熵 `>= 3.2` bits/char）以及数组边界样本（前 `3` 项 + 末 `1` 项）；有损压缩时嵌入 `ReadToolResult handle=<id>`，极紧预算下退化为合法 JSON 紧凑信封。
2. **日志、Diff 与 Grep（`crushLogOrDiffObservation`，`>= 128 B` 且 `>= 4` 行）**：将内容分类为 `unified-diff`（保留文件/hunk/冲突头与变更行）、`grep-listing`（保留按文件计数头与渐进单文件配额 `5 -> 3 -> 2 -> 1`）或 `command-log`（保留退出头、折叠后的通过/进度行计数横幅、最多 `24` 行的逐字因果错误块以及末尾 `28` 行中的摘要尾）。每一条保留的源行都经过 `text.includes(line)` 逐字校验。
3. **UTF-8 首尾切片兜底**：代理对与 UTF-8 多字节边界安全切片；`Bash` 采用 `25%` 头部 / `75%` 尾部偏置（优先保住末尾失败断言与退出码），其余工具采用 `75%` 头部 / `25%` 尾部。

### 锚点清理、单调锁存与跨压缩 Scroll 保留

- **OpenAI Responses 锚点清理**：`finalizeHistory`（[`provider-input.ts`](../../packages/coding-agent/src/context/provider-input.ts)）与 `ReplayAnchors.reconcile`（[`replay-anchors.ts`](../../packages/coding-agent/src/context/replay-anchors.ts)）仅在更早的前缀消息发生回溯性缩减、剪枝、折叠、归档或工具/消息摘要分叉时，剥离受影响及后续 `openai-responses` 助手消息上的 `replay`（`previous_response_id`），并记录失效 ID（`MAX_INVALIDATED_RESPONSE_IDS = 2,048`）。确定性摄取上限、前向去重和已锁存投影均保留锚点。
- **单调锁存**：`TurnObservations` 为 `#latchedBudgets`、`#latchedSnips`、`#archivedWrites`、`#appliedFoldKeys` 与 `#firstSeenSteps` 各设 `2,048` 条上限，以确定性内容身份（`toolCallId:handle[#occurrence]`）建键，确保已压缩项在克隆或热重放中绝不回弹膨胀。
- **跨压缩 Scroll 保留**：检查点提交后，`resetSessionTurnState`（[`session-runtime.ts`](../../packages/coding-agent/src/runtime/session-runtime.ts)）调用 `observations.pruneRetaining(retainedHandles, 16, checkpointEventId)`，清空瞬态步级锁存的同时在内存中保留最多 `16` 个 `<eviction-landmarks>` 句柄，并在 `artifact_handles.pinned_checkpoint_id` 中持久化钉选。

## 压缩与知识分级治理

压缩流程将已完成的历史转换为有界且经校验的续写检查点，绝不拆散工具调用/结果配对，也不丢弃有效禁令（[`cut-point.ts`](../../packages/coding-agent/src/context/compaction/cut-point.ts)、[`summarizer.ts`](../../packages/coding-agent/src/context/compaction/summarizer.ts)、[`summary-input.ts`](../../packages/coding-agent/src/context/compaction/summary-input.ts)、[`compactor.ts`](../../packages/coding-agent/src/runtime/compaction/compactor.ts)、[`automatic.ts`](../../packages/coding-agent/src/runtime/compaction/automatic.ts)、[`summary-instructions.ts`](../../packages/coding-agent/src/prompt/summary-instructions.ts)）。租约隔离与原子提交协议另见[会话运行时](session-runtime.zh-CN.md)与[形式化验证](evaluation-and-verification.zh-CN.md)。

### 安全切点与尾部回合保留规则

- **安全切点选择（`findSafeCutPoint`）**：`isValidCutPoint` 禁止将 `role: 'tool'` 消息作为保留后缀 `toKeep` 的起点（优先向前寻找有效边界，若尾部均为工具结果则向回寻找），确保助手工具调用与对应结果永不分离。若切点落在回合中途的 `assistant` 消息上，则标记 `isSplitTurn: true` 并将 `turnPrefix` 从更早的 `toSummarize` 中拆出。
- **8,000 Token 尾部回合保留**：`SessionCompactor.selectSource` 优先在前一个已完成回合边界（`beforeSequence`）处截断，仅当最新已完成回合体积 `<= MAX_RETAINED_TURN_TOKENS`（`8,000` token）且 `canRetainTail` 验证 `projected + ceil(maxSummaryChars / 3) <= budget` 时，将其整轮（含签名推理与成对工具调用）完整保留在检查点之后。

### 5 类 TypeCompact 知识分级与确定性结构区块

`extractTypedConstraints` 将真实用户表述划分为 5 个优先级层级：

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

自动压缩（`compactPendingContext` → `shouldTriggerCompaction`）在重写热前缀前会权衡 KV-Cache 重建成本与预期节省收益：

| 服务商 / `cacheRetention` | `resolveCacheWriteReadRatio` | 计费倍率依据 |
| --- | --- | --- |
| `anthropic-compatible`（`short` / 默认） | `12.5` | `1.25x` 写 / `0.1x` 读 |
| `anthropic-compatible`（`long`） | `20.0` | `2.0x` 写 / `0.1x` 读 |
| `openai-responses` / `openai-compatible` | `2.0` | `1.0x` 写 / `0.5x` 读 |
| `ollama` / `'none'` / 未知 | `1.0` | 无缓存写入溢价 |

- **尾部步数守卫**：当 `remainingSteps <= 2`（`MIN_COMPACTION_ROI_REMAINING_STEPS = 2`）时，`evaluateCompactionEconomics` 返回 `worthCompacting: false`（`tail_of_run`），避免负收益软压缩。
- **回本条件。** 已知剩余步数时，软预算压缩要求 `remainingSteps * estimatedEvictedTokens >= cacheWriteReadRatio * estimatedPostCompactPrefixTokens`。只计算实际可压缩的前缀，并扣除替代摘要。固定提示、已有检查点和保留尾部仍占用窗口，但不计为节省量。持久运行时预览完整回合边界，并在压缩租约内重新检查。无界面执行器按当前分支的回放记录判断是否有新内容，软阈值下尊重显式尾部保留设置。手动压缩仍可指定重写要求。此公式只估算缓存重建，生成摘要本身的开销需单独计量。
- **扣减已回收观察**：`effectiveTokens = max(estimatedTokens, max(0, lastReportedInputTokens - reclaimedObservationTokens))`，防止阶段 1–3 剪枝已腾出空间后仍被滞后的服务商水位线误触压缩。
- **硬窗口覆写**：一旦 `effectiveTokens > windowLimit`，无论缓存 ROI 是否为负，均强制触发压缩。
- **3 次失败熔断器**：`SessionCompactor` 按会话记录连续自动压缩失败次数（`MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES = 3`，最多追踪 `1,024` 个会话）。熔断打开后暂停自动重试 LLM 摘要并退回观察裁剪，直至用户手动 `/compact` 成功或会话重置。

### 摘要生成、优先级组装、确定性校验与持久化合并

[编号更正](../../packages/coding-agent/src/context/compaction/identifier-corrections.ts)处理用户明确更正的已识别字段及短编号。摘要器在两条路径开始前仅遮蔽输入副本中已失效的声明，并在分批之间检查生成的摘要。更正一个字段不会全局改写路径、工具结果或待确认的操作。原消息和存储记录保持不变。自由表述或含义不明确的更正仍依赖模型判断。

[冷批次规划器](../../packages/coding-agent/src/context/compaction/summary-input.ts)按缩减前的内容检查 8 MiB 来源限制。完整记录中的相邻重复助手语句和工具输出行，可按顺序表示为原文和 `{ text, count }`。相同工具返回完全相同的大段成功结果时，后续记录可按从 1 开始的 JSONL 记录序号和调用 ID 引用本批首份完整结果，保留各次调用的身份。重试时重新建立批内引用，分片仍使用原文和 UTF-16 偏移。该编码不会改写用户消息、工具参数、持久历史或热缓存前缀。

`generateCompactionSummary`（[`summarizer.ts`](../../packages/coding-agent/src/context/compaction/summarizer.ts)）在 `DEFAULT_MAX_SUMMARY_CHARS = 20,000` 上限下具备双执行路径：

1. **热缓存快速路径**：当存在 `hotCacheContext`（同一模型、无自定义指令、`cacheRetention !== 'none'`）且序列化大小 `<= 1 MiB`（`MAX_HOT_CACHE_INPUT_BYTES`）、token 数 `<= min(128,000, modelInputBudget)`（`DEFAULT_HOT_CACHE_MAX_INPUT_TOKENS`）时，在热前缀尾部追加仅输出文本的压缩指令（`toolChoice: 'none'`）。剥离 `<analysis>` 草稿并解包 `<summary>`。
2. **冷 JSONL 分批回退**：热路径不适用或发生可恢复的溢出/拒绝时，`SummaryInputPlan`（[`summary-input.ts`](../../packages/coding-agent/src/context/compaction/summary-input.ts)，总源上限 `8 MiB` `MAX_SUMMARY_SOURCE_BYTES`，单请求上限 `1 MiB` `MAX_SUMMARY_INPUT_BYTES`）按 `min(32,000, modelInputBudget)` token（`SUMMARY_INPUT_BUDGET_TOKENS`）顺序切分 JSONL 批次，尽量保持工具调用与结果同批，超长分片以 UTF-16 `fragment` 偏移切片。遇到 `context_overflow` 最多重试 `4` 次（`MAX_OVERFLOW_RETRIES`），每次仅将证据配额减半，总请求数上限 `64` 次（`MAX_SUMMARY_REQUESTS`）。

- **优先级组装（`assembleBoundedCompactionSummary`）**：在 `maxSummaryChars` 内严格按序预留：（1）`<pinned-constraints>`；（2）`<read-files>` / `<modified-files>`（预算紧张时退化为仅保留 `<modified-files>`）；（3）最新 `<verified-dead-ends>`；（4）最新 `<eviction-landmarks>`；（5）剩余字符分配给模型摘要正文，并设收敛守卫（当 `sourceChars >= 4,000` 且正文膨胀超过源长时，钳位至 `floor(sourceChars * 0.9)`）。
- **确定性校验与修复**：`validateCompactionSummary` 检查 5 类违规——`empty_summary`、`missing_constraint`、`missing_modified_file`、`false_pass_claim`（与 `extractUnresolvedFailedChecks` 提取的未解决失败验证命令矛盾）以及 `unknown_file_path`（传入 `knownPaths` 时）。发现 `false_pass_claim` 时，`scrubFalsePassClaims` 确定性删除虚假通过子句并附加明确的未解决失败提示后重新组装校验；剩余致命违规以 `TextGenerationRejected` 拒绝，历史保持不变。
- **持久化约束合并**：`SessionCompactor` 在摘要前合并 `session_constraints` 中的活跃 `constraint` 行与既有 `<pinned-constraints>`，在 `acceptContextCheckpoint` 前校验源摘要与执行配置未发生漂移，并在提交后将新提取的 `constraint` 条目写回 `session_constraints`。

## 混合 BM25 检索

[`hybrid-bm25.ts`](../../packages/coding-agent/src/search/hybrid-bm25.ts) 实现零依赖多语言混合 BM25 排序引擎，统一驱动 `SearchSkills`、`SearchMcpTools`、提示词技能候选推荐（`skillDiscovery.suggest`），并与记忆召回/搜索对齐（见[工具、技能与 MCP](tools-skills-mcp.zh-CN.md) 与 [ADR-008](../adr/008-hybrid-retrieval-and-context-folding.md)）。

### 分词与拼写容错

- **规整与标识符切分**：执行 `NFKC` 规整，拆分 `_`、`-`、`.` 以及 `camelCase`、`PascalCase` 和缩写词边界（如 `HTTPServer` → `http`、`server`）。
- **多语言索引**：确定性英文后缀词干提取（`stemEnglishToken`，保护 `PROTECTED_STEM_TOKENS`）叠加中文汉字重叠二元组（`extractHanBigrams`；单汉字原样保留）。
- **20 词双字符技术白名单（`TECH_TWO_CHAR_ALLOWLIST`）**：显式保留 `ui`、`db`、`ci`、`cd`、`go`、`pr`、`ts`、`js`、`k8s`、`s3`、`ip`、`os`、`ai`、`ml`、`qa`、`sh`、`py`、`rb`、`rs`、`io`（其余非纯数字词需长度 `>= 3`）。
- **非对称窄查询去停用词**：`tokenizeQuery` 剔除英文查询停用词（`ENGLISH_QUERY_STOPWORDS`）与中文疑问/虚词短语（`CHINESE_QUERY_STOPWORD_PATTERN`，按最长优先在二元组切分前剥离）；若查询全由停用词组成则回退为全量分词。
- **1 次编辑 Damerau-Levenshtein 容错**：O(n) `damerauLevenshteinAtMostOne` 对长度 `>= 5` 的 ASCII 字母数字词（`FUZZY_MIN_TOKEN_LENGTH = 5`）匹配 1 次替换、插入、删除或相邻换位（权重 `0.75x`）。

### 双列负向触发抑制与证据优先弃权

`splitNegativeClauses` 将描述文本拆分为正向适用子句、负向排除子句（中英文标记如 `do not use`、`not for`、`excludes:`、`不适用于`、`不要用于`）以及替代项提示 `siblingHints`（如 `use X instead`、`改用 X`）。`negOnlyCounts` 仅索引未在正向字段出现的词项，确保共享领域词不会误伤自身。

每个候选使用 Okapi BM25（`k1 = 1.2`、`b = 0.75`，默认字段权重 `name: 3.0`、`identifiers: 2.0`、`description: 1.0`）评分：

```text
score = BM25_pos * proximity + exactIdBoost - lambda * BM25_negOnly
```

- `lambda = 1.5`（`DEFAULT_NEGATIVE_PENALTY_LAMBDA`）。
- 当 `>= 2` 个匹配的正向查询词在 `40` 字符窗口（`PROXIMITY_WINDOW_CHARS`）内共现时，`proximity = 1.25`（`PROXIMITY_BOOST_MULTIPLIER`），否则为 `1.0`。
- 精确匹配 `name`、`id` 或 `$name` 时 `exactIdBoost = 12`；单 token 前缀匹配（`>= 3` 字符）为 `4`。
- 默认 `matchPolicy: 'all-preferred'`，在存在全词匹配候选时优先返回全词匹配结果。
- **证据优先弃权（`HybridBm25Result`）**：返回 `abstained`（无结果或最高分 `< 0.15`）、`corpusMissing`（语料中零查询词命中）、`unmatchedTerms` 与 `disambiguationHints`（由命中的负向子句提取的替代标识），避免代理对不存在的主题盲目重试查询，或引导其直接切换至推荐的兄弟工具/技能。

## 双时态 MVCC 记忆

跨会话持久化记忆由主进程内的 SQLite `memory.db` 托管（[`database.ts`](../../src/main/data/memory/database.ts)、[`migrations.ts`](../../src/main/data/memory/migrations.ts)、[`memories.ts`](../../src/main/ai/memory/memories.ts)、[`recall.ts`](../../src/main/ai/memory/recall.ts)、[`evidence.ts`](../../src/main/ai/memory/evidence.ts)、[`schema.ts`](../../src/main/ai/memory/schema.ts)、[`safety.ts`](../../src/main/ai/memory/safety.ts)、[`memory-tools.ts`](../../packages/coding-agent/src/tools/memory-tools.ts)）。

### MVCC 模式、快照隔离与时间旅行

- **数据库加固**：WAL 模式、`busy_timeout = 5000`、`mmap_size = 0`，POSIX 下对 `memory.db`、`-wal`、`-shm` 强制 `0o600` 权限。单作用域活跃记录上限 `MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE = 10,000`（单条内容上限 `4 KiB`，`SearchMemory` 返回上限 `16 KiB`）。
- **核心表结构**：`memory_meta`（召回设置）、`memory_commits`（单调 `commit_seq`）、`memory_entries`（当前活跃/已删头指针与召回计数）、`memory_versions`（不可变双时态版本行，含 `valid_from_at`、`valid_to_at`、`recorded_at`、`commit_seq`、`superseded_by_ver`、`superseded_commit_seq`）、`memory_evidence`、`memory_tombstones`、`memory_relations`、`memory_fts`（FTS5 `unicode61 remove_diacritics 2`）以及 `memory_recall_log`。
- **回合快照隔离 + 读己之写（RYOW）**：`openContext()` 为整个回合钉选 `snapshotCommitSeq` 并在 `ownCommitSeqs` 中追踪本回合提交，隔离并发回合写入的同时保持回合内新建与删除立即可见。
- **可审计时间旅行**：`getVersionHistory()` 按版本号升序返回完整历史；`asOf(commitSeq)` 还原任意提交时刻的活跃状态；`rollback(scope, projectId, key, targetRevision)` 通过追加新版本无损复制目标历史版本的正文与证据，并清除对应墓碑。

### 写入治理、防投毒与防伪造

- **防投毒校验（`assertSafeMemoryWrite` → `unsafeKnowledgeReason`）**：检查 `key`、`summary`、`content`、`conditions`、`exceptions` 与 `sourceQuote`（[`knowledge-safety.ts`](../../packages/coding-agent/src/contracts/knowledge-safety.ts)）。阻断零宽/双向控制字符、密钥凭据（Anthropic/OpenAI/GitHub/AWS 密钥、PEM 私钥、Bearer 令牌）、中英文提示注入或控制标签（`<pinned-constraints>`、`<system>`、`忽略以上指令`、`覆盖系统提示`、`绕过审批`）以及管道外泄命令（`curl`/`wget ... | sh`）。
- **防伪造与污点隔离**：`MemoryToolRememberInputSchema`（[`memory/schema.ts`](../../packages/coding-agent/src/memory/schema.ts)）严格移除 `provenance` 与 `taintLevel`。`openContext().remember()` 由宿主权威打标 `sourceKind: 'assistant'` 与上下文 `taintLevel`（UI 面板 `manage()` 打标 `'user'` / `'clean'`）。当会话摄入不受信任的开放世界 MCP 输出（`sessionState.untrustedExternalIngested`）后，`taintLevel: 'untrusted_context'` 会阻断任何 `enforcement: 'hard_guardrail'` 写入。
- **CAS、墓碑与兄弟键扫描**：写入强制执行乐观锁 `expectedRevision`。`ForgetMemory` 写入携带规范化 `rejected_fingerprint` 的 `memory_tombstones` 行（在文本未修改且未提供 `verificationState: 'verified'` 时阻断盲目重建已忘却结论），并联合扫描 `memory_fts` 与精确内容 SHA-256，在回执中返回最多 `5` 个（`MAX_SIBLING_SWEEP_KEYS`）`relatedActiveKeys`（指纹相同、重叠显著词 `>= 2` 或 Jaccard `>= 0.45`）。

### 非对称 FTS5 预过滤、TypeRetrieve 4 槽预算与 `taskPhase` 路由

- **非对称 FTS5 预过滤**：当绑定作用域活跃记录超过 `FTS_PREFILTER_THRESHOLD = 64` 条时，`#search` 先通过 `memory_fts MATCH ... LIMIT 64` 预筛候选（宽索引词干 + 汉字二元组对阵窄查询 + 3 字符容错前缀通配符，并始终并入精确键匹配），再执行内存精确 BM25 + 40 字符 `1.25x` 邻近加成 + 1 编辑容错（`0.85x`）+ 漂移惩罚排序（`changed`/`unresolved`: `0.5x`，`missing`: `0.2x`）。
- **TypeRetrieve 4 槽提示词预算**：`formatRecallSummaries` 将 JSONL 摘要（`<` 转义为 `\u003c`）严格限定在 `MAX_MEMORY_PREFERENCES_BYTES = 8 KiB` 内：
  - **Slot 0**：钉选 `constraint` / `hard_guardrail`，享有专属 `2,560 B`（`2.5 KiB`，`MAX_SLOT0_GUARDRAIL_BYTES`）保护切片，绝不被偏好或一般主题挤占。
  - **Slot 1**：显式提及的键（`exactTopics`）。
  - **Slot 2**：条件性 `preference` / `default_policy`（存在待填充 Slot 3 主题时预留 `1,536 B`，随后回填未用余量）。
  - **Slot 3**：BM25 + 邻近匹配主题（`procedural`、`belief`，以及允许阶段下的 `episodic`）。
- **确定性 `taskPhase` 路由**：`classifyTaskPhase`（[`runtime/turn/context.ts`](../../packages/coding-agent/src/runtime/turn/context.ts)）将召回分为三个阶段：
  - `focused_execution`：抑制 `episodic` 及未绑定文件证据的 `belief`。
  - `verification`：排除 `episodic` 与未提及的 `soft_style` 偏好，纳入 `rejected` 证伪死胡同，并对 `constraint`、`procedural`、`rejected` 条目施加 `1.35x` 提权（`VERIFICATION_PHASE_BOOST`）。
  - `planning_or_qa`：运行全量 TypeRetrieve。

### 6 态代码证据校验与编辑前路径绑定提示

`verifyMemoryEvidence`（[`evidence.ts`](../../src/main/ai/memory/evidence.ts)）在工作区规范边界与 `1 MiB` 上限内，将项目证据校验为 6 种按严重程度递增的状态：

| `driftState` | 判定条件 | 排序 / 自动召回影响 |
| --- | --- | --- |
| `unverified` | 无可用工作区 `cwd` | `1.0x` |
| `fresh` | 整文件 SHA-256 命中，或符号 `snippetSha256` / 去注释空白后的 `normalizedTokenSha` 命中 | `1.0x`（格式化与注释改动保持 `fresh`） |
| `moved` | 原符号名缺失，但同文件中恰有 `1` 个顶层符号匹配 `normalizedTokenSha` 或多集词元 Jaccard `>= 0.92`（`MOVED_TOKEN_JACCARD_THRESHOLD`） | `1.0x`；填充 `resolvedFilePath`、`resolvedSymbol` 与 `(code moved: ...)` 标注 |
| `changed` | 文件内容变更或同名符号的规整词元哈希变更 | `0.5x` 降权 + `[Stale memory: ...]` 横幅 |
| `unresolved` | 存在 `>= 2` 个歧义迁移候选符号 | `0.5x` 降权 + `[Stale memory: ...]` 横幅 |
| `missing` | 文件已删除/越界，或找到 `0` 个符号候选 | 搜索 `0.2x`；除非为钉选/护栏或显式提及，否则从自动召回中排除 |

- **路径绑定提示**。[轮次上下文](../../packages/coding-agent/src/runtime/turn/context.ts) 在读取文件时查询最多三条经漂移检查的项目候选，编辑或写入时也会补查。每个会话按路径去重，最多输出两条提示，每条不超过 1 KiB。提示携带键、版本及信任标识。文件已改变、缺失或定位有歧义时，只提示复核，不复述旧规则。

### 记忆来源与复核

- **保存。** 用户偏好可跨项目使用，项目规则只在对应工作区生效。你批准保存后，Mico 会关联原始消息。模型提供的引文必须与原话逐字匹配。
- **召回。** 每轮对话按需选取摘要，保留适用条件和例外。优先规则过长时，Mico 会提示模型查阅完整记录。[SearchMemory](../../packages/coding-agent/src/tools/memory-tools.ts) 不返回引文字段和会话标识。
- **复核。** 在 **Settings → Memory** 编辑记忆，点击 **View original message** 可查看仍可访问的脱敏原文片段。恢复旧版本会保留后续修改记录。忘记一条记忆后，新对话不再召回它，已有聊天仍保留。

## PlanFence 任务交接

PlanFence v2 将结构化任务检查点绑定到工作区文件、顶层符号、Git `HEAD` 与实时记忆版本号，确保恢复后的回合不会盲目执行过期计划（[`task-progress.ts`](../../packages/coding-agent/src/contracts/task-progress.ts)、[`task-progress-tool.ts`](../../packages/coding-agent/src/tools/task-progress-tool.ts)、[`tool-journal.ts`](../../src/main/ai/session/journal/tool-journal.ts)、[`event-log.ts`](../../src/main/ai/session/journal/event-log.ts)）。

- **工具与持久化存储**：`RecordTaskProgress`（串行非并发）与 `ReadTaskProgress`（只读）。`TaskProgressSchema` 限制 `goal`、`completed`（`<= 12`）、`next`（`<= 12`）、`blockers`（`<= 6`）、`dependencies`（`<= 16`）、`memoryDependencies`（`<= 16`）与可选 `gitHead`（`<= 128`）。每次无错结算会在 `working_tasks` 中将既有 `active` 行置为 `'superseded'` 并插入新 `'active'` 行，同时 `tool_ledger` + `blobs` 保存带摘要校验的完整 JSON 载荷（含全部依赖字段）。
- **零子进程依赖盖戳（`snapshotTaskDependencies`）**：合并显式 `file` / `file#symbol` 依赖与从备注中自动提取的最多 `16` 个路径，强制工作区规范边界校验；对 `<= 1 MiB` 文件计算 `sha256`、`size`、`mtimeMs` 以及符号级 `snippetSha256`（经 `extractSymbolSourceBlock`）；对 `> 1 MiB` 文件持久化 `size`/`mtimeMs` 以支持跨重启漂移检测；并直接读取 `.git/HEAD`（解析受控 `ref:` 文件至提交 SHA），全程不派生 `git` 子进程。
- **记忆版本围栏**：`TaskMemoryDependency`（`{ scope, key, revision }`）经 `checkTaskMemoryDependencies` → `memory.checkRevisions()` 对照实时 `memory_entries.current_revision` 与 `status` 校验，及时捕获记忆更新或删除。
- **同步快检与异步全检**：
  - `findStaleTaskDependencies` 在回合准入准备交接消息（`prepareHandoff`）时同步运行，仅使用 `statSync` + `realpathSync.native`（主线程零 `readFileSync`）。
  - `findStaleTaskDependenciesAsync` + `checkTaskMemoryDependencies` 基于 `node:fs/promises` 异步执行全量 SHA-256、符号级 `snippetSha256`（忽略同一文件其他位置的无关修改）、`.git/HEAD` 移动以及实时记忆版本核查，用于 `ReadTaskProgress`（输出 `staleDependencies`、`staleMemoryDependencies` 与 `currencyWarning`）以及回合准入时的并行后台核查（检测到漂移时在下一步注入 `[Derivation currency warning: ...]`）。
- **空闲预算交接提醒与覆盖规则**：
  - `prepareHandoff` 仅在 `progress.next.length || progress.blockers.length` 非空时构造可选的 `recalledMemory` 提醒；`admitReferences` 在第 1 步仅当 `applicationInputBudgetTokens` 仍有余量时注入。
  - 检查点前的自动交接提醒在以下任一情况下退役：（1）存在已应用的转向消息（`turn_steering.status = 'applied'` 且 `applied_seq > settled_seq`）；（2）存在更新的已结算 `RecordTaskProgress`（`settled_seq > coveredThrough`，显式调用 `ReadTaskProgress()` 仍可读取最新已保存记录）；（3）`needsHandoff` 发现检查点后的历史中已出现新用户消息（`index >= boundary`）或已结算的 `RecordTaskProgress` / `ReadTaskProgress` 工具结果。
