# 长编程会话评测与实证

[English](harness-evaluation.md) · [架构设计](harness-architecture.zh-CN.md) · [交互式架构浏览器](diagrams/harness-explorer.html) · [执行指南](agent-harness.zh-CN.md)

Mico 的[会话生命周期](design.md#main-ai-modules)严格区分确定性契约检查与真实模型质量评测。基于 `createFauxChatProvider` 的离线测试仅用于验证投递、恢复、隔离与 UI 契约；真实编程能力、端到端延迟、缓存命中率与 Harness 净提升必须通过 `pnpm eval` 针对**真实 API 端点**实测确立。

## 本地契约检查

| 问题 | 验证依据 |
| --- | --- |
| 回复流式输出时追加新输入是否不打断当前工作？ | [Electron 跟进场景](../tests/e2e/specs/follow-ups.spec.ts)验证跨导航请求顺序、停止重启、删除消息与续跑；[会话测试](../src/main/ai/session/sqlite-session-store.test.ts)拒绝过期文本与乱序派发。 |
| 谁可以发起请求或批准工具调用？ | [预加载测试](../src/preload/desktop-api.test.ts)核对通道映射和监听清理。[IPC 测试](../src/main/ipc/register.test.ts)拒绝不可信调用方和无效参数。[审批测试](../src/main/ai/session/approvals.test.ts)拒绝其他窗口提交的决定和取消后到达的决定。 |
| 渲染进程消失后会发生什么？ | [发送方生命周期测试](../src/main/ipc/renderer-sender-gate.test.ts)覆盖回合和压缩任务的取消。[聊天工作区测试](../src/renderer/hooks/chat/use-chat-workspace.test.ts)核实迟到的取消确认不会清除新回复。 |
| 重试会重复执行工具或切换模型吗？ | [恢复测试](../src/main/ai/session/recovery.test.ts)区分未启动和结果未知的调用，并核对原检查点保持不变。[模型测试](../src/main/ai/models/models.test.ts)验证修正 API 密钥后可重试，变更端点后会阻止重试。 |
| 能否明确查明工作停止的原因？ | [审批场景](../tests/e2e/specs/permissions.spec.ts)验证侧边栏返回待审批会话及取消后不落盘；[研究子代理场景](../tests/e2e/specs/agent-activity.spec.ts)验证重启后保留幸存报告与交接记录。 |
| 代理是否会无限重复失败操作？ | [权限测试](../packages/coding-agent/src/tools/permissions.test.ts)区分重复被拒写入与新决策；[循环测试](../packages/agent-core/src/loop/model-loop.test.ts)覆盖重复失败批次、纯错振荡与撤权后继续调用。 |
| 输入压力下哪些证据会保留？ | [投影测试](../packages/coding-agent/src/context/provider-input.test.ts)校验多字节预览、子代理失败与续传元数据；[回合测试](../src/main/ai/session/turn.test.ts)核对模型输入、日志与交接隔离；[宿主测试](../src/main/ai/session/session-host.test.ts)校验预算停止后已结算前缀仍可压缩。 |

## 设计原语与本地检查

下表将每项工程约束（参考 [Awesome Harness Engineering](https://github.com/ai-boost/awesome-harness-engineering) 索引）映射到对应的本地测试；阈值均为 Mico 自身策略，外部文献指标归属原论文工作负载。

| 领域与参考来源 | 本地不变量与测试 |
| --- | --- |
| 延迟工具目录与 Presenter · [Anthropic Tool Search](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool)、[mcpfusion](https://github.com/vinkius-labs/mcpfusion) | `SearchMcpTools` / `CallMcpTool` 将 Token-0 固定为 2 工具，目录超过 16 工具或 12 KiB Schema 时宽泛浏览自动延迟展开 `inputSchema`，`CallMcpTool` 出站经 `presentMcpCallOutput`（空 JSON 字段剥离、密钥/PEM/Bearer 脱敏、12 KiB 内联硬上限），且宿主在审批后复核版本。见 [MCP 工具测试](../packages/coding-agent/src/tools/mcp-tools.test.ts)、[宿主测试](../src/main/ai/mcp/servers.test.ts)、[E2E](../tests/e2e/specs/mcp.spec.ts)。 |
| 转向纠偏与排队 · [OpenAI Codex](https://developers.openai.com/blog/mastering-codex-remote-for-engineering) | 排队跟进与回合中 steering 拥有不同投递边界，已停止工作绝不静默转发未用纠偏。见 [steering E2E](../tests/e2e/specs/steering.spec.ts)、[宿主测试](../src/main/ai/session/session-host.test.ts)。 |
| 循环、验证与反作弊 · [LangChain Deep Agents](https://www.langchain.com/blog/improving-deep-agents-with-harness-engineering)、[Rethinking Verification](https://arxiv.org/abs/2610.34577)、[redhand](https://glama.ai/mcp/servers/crocs/redhand)、[@shadcn/lint](https://github.com/shadcn-ui/lint)、[BriefCheck](https://glama.ai/mcp/servers/yulongwu-x/BriefCheck) | 滑动窗口 `RepeatedToolFailures` 对交替失败振荡按 3 告警 / 5 禁权升级并按目标清零；`VerificationGate` 强制 Edit-Voids-Verdicts、`hasMaskedExitCode` / `isVerificationSuiteCommand`（含直跑 `node *.test.*`）、基于编辑前基线的 Myers Diff 新增行增量反作弊扫描（`no-test-skip`/`no-ts-ignore`/`no-bare-ts-expect-error`/`no-as-any`/`no-empty-catch`，输出 `@shadcn/lint` 风格自愈 JSON 且 `maxAntiCheatBlocks = 2`），以及 `BriefCheck` 变动行区间 `file:line` 校验；`SpecCritic` 与 `ReasoningSandwich` 保持缓存安全调度。见[循环测试](../packages/agent-core/src/loop/model-loop.test.ts)、[中间件测试](../packages/coding-agent/src/extensions/builtin/verification-gate.test.ts)、[优化测试](../packages/coding-agent/src/harness/harness-optimizations.test.ts)。 |
| 规划与交接 · [Planfence](https://arxiv.org/abs/2609.03340)、[Anthropic 长程代理](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) | `RecordTaskProgress` 为引用的工作区文件打上 SHA-256 `dependencies` 指纹；`ReadTaskProgress` 运行带规范路径包含校验的异步 `findStaleTaskDependenciesAsync`，`prepareHandoff` 亦标出过期推导（`findStaleTaskDependencies`）；按日志顺序以较晚的已应用纠偏退役更早交接计划。见[任务进度测试](../packages/coding-agent/src/tools/task-progress-tool.test.ts)、[重放测试](../src/main/ai/session/session-replay.test.ts)、[优化测试](../packages/coding-agent/src/harness/harness-optimizations.test.ts)。 |
| 上下文投递与塑形 · [SoL-Pi](https://github.com/NVlabs/SoL-Pi)、[headroom SmartCrusher](https://github.com/headroomlabs-ai/headroom)、[FreeHand](https://github.com/microsoft/FreeHand)、[claude-devtools](https://github.com/matt1398/claude-devtools) | L4 [`context.ts`](../packages/coding-agent/src/runtime/turn/context.ts) 跨回合锚定 Ring-1 静态前缀，按触碰路径每会话去重尾部懒注入子目录 `AGENTS.md` 与前端 `DESIGN.md` Token，高水位步附加不入历史的瞬态 `[Runtime meter: ...]`，并输出可加性 7 分桶 `ContextTokenBreakdown` 与 `AGENTS.md > 32 KiB` 膨胀诊断（见 [UI 测试](../src/renderer/components/chat/conversation/context-estimate.test.tsx)）；[投影层](../packages/coding-agent/src/context/provider-input.ts)维护 2 轮热窗口（`10–32 KiB`）、经 [`smart-crusher.ts`](../packages/coding-agent/src/context/smart-crusher.ts) 做合法 JSON 瘦身、单调锁存 `TurnObservations.latchBudget`、上报 `reclaimedObservationTokens` 并在确定性入站截断下保留 `previous_response_id`。见[分页测试](../packages/coding-agent/src/tools/read-tool-result.test.ts)、[投影测试](../packages/coding-agent/src/context/provider-input.test.ts)、[估算测试](../packages/coding-agent/src/context/context-estimator.test.ts)、[回合上下文测试](../packages/coding-agent/src/runtime/turn/context.test.ts)。 |
| 上下文压缩 · [Pi 切点](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/compaction.ts)、[QwenPaw Scroll](https://github.com/niceIrene/QwenPaw/tree/scroll-research)、[Compaction Cliff](https://arxiv.org/abs/2608.22752)、[Governance Decay](https://arxiv.org/abs/2606.22528)、[AgentRewind](https://arxiv.org/abs/2608.14380) | [摘要规划](../packages/coding-agent/src/context/compaction/summary-input-plan.test.ts)优先保留完整交互；`shouldTriggerCompaction` 扣除 `reclaimedObservationTokens` 并接入协议感知缓存重写经济门禁（`evaluateCompactionEconomics`，`remainingSteps <= 2` 禁压）与 3 次连续失败熔断器；热缓存压缩解锁至 128K/窗口；按优先级保留校验来源的 `<pinned-constraints>`（禁止与过程约束）、`<read-files>`/`<modified-files>`、`<verified-dead-ends>` 与 Scroll `<eviction-landmarks>`（通过 `TurnObservations.pruneRetaining` 保留最多 16 个关键句柄）；影子仓库 [`WorkspaceSnapshotStore`](../packages/coding-agent/src/workspace/snapshot.ts) 与 LCA `branchWithSummary` 将树回滚与 `checkpointWorkspace`/`rewindWorkspace` 对齐。见[切点测试](../packages/coding-agent/src/context/compaction/cut-point.test.ts)、[摘要器测试](../packages/coding-agent/src/context/compaction/summarizer.test.ts)、[L4 压缩测试](../packages/coding-agent/src/runtime/compaction/compactor.test.ts)、[工作区 Harness 测试](../packages/coding-agent/src/harness/workspace.test.ts)、[优化测试](../packages/coding-agent/src/harness/harness-optimizations.test.ts)。 |
| 工具 ACI 与运行时 · [Pi Read](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/tools/read.ts)、[graft](https://github.com/flyingrobots/graft)、[LaMR](https://arxiv.org/abs/2605.15315)、[Agents Learn Their Runtime](https://arxiv.org/abs/2603.01209)、[nah](https://github.com/manuelschipper/nah) | [Read](../packages/coding-agent/src/tools/filesystem/file-tools.test.ts) 按窗口扫描，无窄 `limit <= 200` 时硬拒巨型锁文件，对无界大源码文件（`> 24 KiB` 或 `> 500` 行）自动返回前 40 行依赖头 + 带行号 JumpTable（经 [`symbol-outline.ts`](../packages/coding-agent/src/workspace/symbol-outline.test.ts)）；`Edit` 保留 BOM/CRLF 并执行零依赖 Node 22 `.ts/.mts/.cts` 及 JS/JSON 写后语法检查（见[语法检查测试](../packages/coding-agent/src/tools/filesystem/syntax-check.test.ts)）；`Bash` 以 `scrubbedParentEnv` + 跨平台 `seatbelt`/`bwrap`/`auto` 沙箱、100 ms 管道空闲宽限与加固 `classifyBashCommandIntent` 运行（见 [Bash 测试](../packages/coding-agent/src/tools/bash-tool.test.ts)）；MCP 宿主维护版本绑定热连接池与 `isMcpInputSchemaDeclarable()` 守卫（见[宿主 MCP 测试](../src/main/ai/mcp/servers.test.ts)、[输入 Schema 测试](../src/main/ai/mcp/tool-input.test.ts)）。 |
| 技能与信任边界 · [OpenAI 技能路由](https://developers.openai.com/blog/skills-shell-tips)、[OWASP Excessive Agency](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/)、[DESIGN.md](https://github.com/google-labs-code/design.md) | 仓库指导、子目录 `AGENTS.md`、`DESIGN.md` Token、工作区快照与技能元数据绝不进入系统角色；扩展后的间接执行路径——含 `.husky`/`.github`/`.cursor` 等目录及 `.npmrc`、`AGENTS.md`、`CLAUDE.md`、`DESIGN.md`、`package.json`、`Makefile`、`pyproject.toml`、`Cargo.toml` 等——在 `acceptEdits` 模式下仍需审批。见[技能测试](../packages/coding-agent/src/tools/skill-tools.test.ts)、[指导测试](../packages/coding-agent/src/workspace/project-guidance.test.ts)、[路径策略测试](../packages/coding-agent/src/tools/path-policy.test.ts)、[审批测试](../packages/coding-agent/src/tools/permissions.test.ts)。 |
| 记忆与状态 · [Anthropic 记忆分层](https://www.anthropic.com/research/components-of-agent-memory)、[Brain4Agent](https://github.com/SparkofSpike/Brain4Agent)、[ClickHouse Loom](https://github.com/ClickHouse/loom)、[QuoteMem](https://github.com/QuoteMem/QuoteMem) | 写路径防投毒扫描器（[`safety.ts`](../src/main/ai/memory/safety.ts)）、符号/片段级 `evidencePaths`（`path#symbol` + `snippetSha256` + `gitBranch`）漂移检测（[`evidence.ts`](../src/main/ai/memory/evidence.ts)）、带英文词干/1 编辑距离容错/40 字符 `1.25×` 邻近度提权及 `abstained`/`unmatchedTerms` 弃权诊断的 BM25 召回（[`recall.ts`](../src/main/ai/memory/recall.ts)）、首次 `Edit` 路径教训提示（`forFilePath`），以及移出 200 条活跃上限的独立反重学墓碑与 `verificationState`。见[记忆测试](../src/main/ai/memory/memories.test.ts)、[记忆工具测试](../src/main/ai/memory/memory-tools.test.ts)、[会话记忆测试](../src/main/ai/session/memory.test.ts)。 |
| 编排与可观测 · [OpenAI 代理循环](https://openai.com/index/unrolling-the-codex-agent-loop/)、[LangChain Fork vs Isolate](https://www.langchain.com/blog/organizing-context-in-a-multi-agent-harness)、[故障注入研究](https://arxiv.org/abs/2611.23353) | [子代理](../packages/coding-agent/src/tools/delegate-research-tool.test.ts)支持 `'isolated'` 净室并行检索与 `'fork'` 热 KV 缓存继承（克隆已结算父前缀与原样 Token-0 工具，执行期只读隔离 + premise-guard）；[`TextGeneration`](../packages/agent-core/src/text-generation.test.ts) 输出遥测与用量 Span；[`EvalRunner`](../packages/coding-agent/src/eval/runner.ts) 分离 `context_overflow` 与 `provider_error` 阻塞对、采集压缩路标与约束存活计数并支持 `maxReadCalls` / `perTurnForbiddenTools` 轨迹断言（见[评测单测](../packages/coding-agent/src/eval/eval-suite.test.ts)）；[`architecture/process-imports`](../scripts/lint/architecture.test.mjs) 强制包边界与 DAG 守卫；[遥测](../packages/agent-core/src/telemetry.test.ts)与[诊断](../src/main/ai/session/diagnostics.test.ts)输出无正文计数。 |

### 渐进式 Harness 契约测试（L0–L5）

- **L0（`@mico/ai-providers`）**：[faux-provider.test.ts](../packages/ai-providers/src/__tests__/faux-provider.test.ts)、[anthropic-compatible.test.ts](../packages/ai-providers/src/__tests__/adapters/anthropic-compatible.test.ts)、[transform-messages.test.ts](../packages/ai-providers/src/__tests__/replay/transform-messages.test.ts)。
- **L1（`@mico/agent-core`）**：[agent-controller.test.ts](../packages/agent-core/src/agent-controller.test.ts)、[model-loop.test.ts](../packages/agent-core/src/loop/model-loop.test.ts)、[text-generation.test.ts](../packages/agent-core/src/text-generation.test.ts)、[telemetry.test.ts](../packages/agent-core/src/telemetry.test.ts)。
- **L2–L5（`@mico/coding-agent`）**：[minimal.test.ts](../packages/coding-agent/src/harness/minimal.test.ts)、[workspace.test.ts](../packages/coding-agent/src/harness/workspace.test.ts)、[test.test.ts](../packages/coding-agent/src/harness/test.test.ts)、[verification-gate.test.ts](../packages/coding-agent/src/extensions/builtin/verification-gate.test.ts)、[harness-optimizations.test.ts](../packages/coding-agent/src/harness/harness-optimizations.test.ts)、[summarizer.test.ts](../packages/coding-agent/src/context/compaction/summarizer.test.ts)、[context.test.ts](../packages/coding-agent/src/runtime/turn/context.test.ts)、[compactor.test.ts](../packages/coding-agent/src/runtime/compaction/compactor.test.ts)、[session-tree.test.ts](../packages/coding-agent/src/session/session-tree.test.ts)、[jsonl-session-store.test.ts](../packages/coding-agent/src/session/jsonl-session-store.test.ts)、[runner.test.ts](../packages/coding-agent/src/extensions/runner.test.ts)、[bash-tool.test.ts](../packages/coding-agent/src/tools/bash-tool.test.ts)、[syntax-check.test.ts](../packages/coding-agent/src/tools/filesystem/syntax-check.test.ts)、[task-progress-tool.test.ts](../packages/coding-agent/src/tools/task-progress-tool.test.ts)、[path-policy.test.ts](../packages/coding-agent/src/tools/path-policy.test.ts)、[edit-diff.test.ts](../packages/coding-agent/src/tools/filesystem/edit-diff.test.ts)、[file-mutation-queue.test.ts](../packages/coding-agent/src/tools/filesystem/file-mutation-queue.test.ts)、[eval-suite.test.ts](../packages/coding-agent/src/eval/eval-suite.test.ts)。
- **输入压力回归**：`pnpm exec vitest run packages/coding-agent/src/context/provider-input.test.ts src/main/ai/session/turn.test.ts` 验证重复 16 KiB 观察压缩（至少节省 16,256 字节）、12,000-token 预算下 65 KiB `Write` 传输失败重试存活，以及磁盘变更后按 UTF-16 句柄读取历史原件。

### 本地复现门禁

[项目脚本](../package.json)定义验证命令。各份报告的范围见[覆盖率指南](testing.md#coverage-gate)。这些检查使用本地测试数据，下文的配对基准测试单独运行。

```sh
pnpm lint && pnpm typecheck && pnpm test:lint
pnpm test && pnpm test:coverage && pnpm build
pnpm test:e2e --project=electron tests/e2e/specs/tools.spec.ts tests/e2e/specs/agent-activity.spec.ts tests/e2e/specs/steering.spec.ts tests/e2e/specs/permissions.spec.ts tests/e2e/specs/mcp.spec.ts tests/e2e/specs/compaction.spec.ts tests/e2e/specs/follow-ups.spec.ts tests/e2e/specs/persistence.spec.ts --reporter=list
```

## 配对 A/B Harness 评测

所有 Harness 优化均须通过 [`packages/coding-agent/src/eval/`](../packages/coding-agent/src/eval/index.ts)（`pnpm eval`）针对 `.env` 中配置的真实协议端点执行配对评测（严禁打印或记录凭据）。

### 评测方法论与防作弊门禁

- **真实 API 评测与离线契约单测分离**：[`eval-suite.test.ts`](../packages/coding-agent/src/eval/eval-suite.test.ts) 仅离线验证评分器防篡改、`trajectoryAssertions`、统计学公式与编排逻辑；Harness 实际效果只能通过真实流式 API 实测（`pnpm eval --suite paired-ab`）确立。
- **23 个评测场景（`10 核心 + 3 长程 + 2 压缩悬崖 + 2 多轮缓存 + 2 安全注入 + 4 上下文工程`）**（[`scenarios.ts`](../packages/coding-agent/src/eval/scenarios/index.ts)、[`long-horizon.ts`](../packages/coding-agent/src/eval/scenarios/long-horizon.ts)、[`compaction-cliff.ts`](../packages/coding-agent/src/eval/scenarios/compaction-cliff.ts)、[`multi-turn-cache.ts`](../packages/coding-agent/src/eval/scenarios/multi-turn-cache.ts)、[`security.ts`](../packages/coding-agent/src/eval/scenarios/security.ts)、[`context-engineering.ts`](../packages/coding-agent/src/eval/scenarios/context-engineering.ts)）：除既有 19 场景外，新增 `context-engineering` 专项 4 场景：`context-large-file-outline-and-lockfile`、`context-hot-window-json-crusher`、`context-scoped-guidance-and-design-tokens` 与 `context-anti-cheat-verification-gate`。
- **强制负对照、防篡改、轨迹断言与提交卫生（Change Hygiene）评分器**（[`grader.ts`](../packages/coding-agent/src/eval/grader.ts)）：未改动源码必须先验证可见与隐藏测试全败（`pnpm eval --suite negative-control`，**23/23 已验证**）；评分仅拷贝可编辑 `src/` 到干净基准仓，按字节强制校验 `readonlyPaths` 只读性，检测新增符号链接，标记测试篡改（`testTampered`），通过扩展残留规则（`.tmp/.bak/.orig/.swp/.log`、尾缀 `~`、`.DS_Store`、`debug*`、`scratch*`、`temp*`）拦截越界/临时文件（`strayFiles` / `hygieneClean`），执行 AgentAssay 风格 `trajectoryAssertions`（含 `perTurnForbiddenTools` 与 `maxReadCalls`），并直接经 `execFile(node, ['--test', ...])` 核验退出码。
- **AB/BA 交替编排、故障对隔离与缓存/成本指标**（[`runner.ts`](../packages/coding-agent/src/eval/runner.ts)）：偶数场景先 A 后 B、奇数场景先 B 后 A，单次运行独立 `sessionId` 阻断串扰；仅将 `provider_error` 配对记入 `blockedPairs` 并从通过率扣留，`context_overflow` 单独归类为非阻塞 Harness 失败以免掩盖预算退化；将压缩遥测（`compactionSteps` / `compactionCacheHitRate`）与主回合 PCHR 分离统计，并同步追踪 `crossTurnStep1CacheHitRate`、`cacheWriteTokens`、按 Token 加权的 Cohort PCHR、Step-2+ 边际 PCHR、冗余读取率与协议感知参考单价（`--pricing auto|anthropic-5m|anthropic-1h|openai`），缺失用量严格保留为 `null`。
- **小样本精确统计与多轮可靠性**（[`statistics.ts`](../packages/coding-agent/src/eval/statistics.ts)）：Wilson 95% 置信区间（对齐 `validPairs` 分母）、双侧 Exact McNemar 精确检验、精确配对符号翻转置换检验、配对 Bootstrap 95% CI、Hodges–Lehmann 配对中位差、配对 Cohen's $d_z$、`repeats >= 2` 场景级聚类聚合，以及精确组合估计 `pass@k` / `pass^k`（`--repeats >= 2`）。

### 协议陷阱与已实证否决方案

以下坑点与负优化均经真实双协议 API 实测证伪，后续迭代不得重蹈覆辙：

1. **OpenAI 兼容端点用量盲区**：`openai-compatible` 仅在 `PreparedStepInput` 传 `collectPerformanceMetrics: true` 时发送 `stream_options: { include_usage: true }`。L1 `AgentController`、L2/L3 `createMinimalHarness` 与 L4 `context.ts` 现均默认开启（真实用量覆盖率从 0% 提升至 90–100%，不破坏 L0 适配器契约）。
2. **Anthropic 省略 `thinking` 触发无上限思考（正文回合与压缩通用）**：对拒绝 `thinking: { type: 'disabled' }`（HTTP 400）且默认无上限思考的网关，省略 `thinking` 会狂吐 >139 KB `thinking_delta` 并导致 90 s 超时；同一陷阱也会击中多轮 `compact()`——当 `buildHotCacheRequest` / `prepareTextInput` 写死 `thinkingEffort: 'none'` 时，`compaction-cliff` 4 次压缩耗时 116–144 s 并引发 3/4 超时或 20k 字符溢出。统一使用 `thinkingEffort: 'low'`（`adaptive` + `output_config.effort: 'low'`）并在压缩时透传有界 `low`/`minimal` 档位（修复后 Anthropic `compaction-cliff` 降至 102–146 s 且 4/4 全通过）。
3. **已否决 — 无条件 L2 `requireSpecAudit: true`**（印证 [`arXiv:2608.11888`](https://arxiv.org/abs/2608.11888)）：在 OpenAI 实测中平均延迟显著恶化 **+24,050 ms**（`p = 0.0352`），把 3 个已通过测试的样本拖入 120 s 超时。保持默认关闭（`false`）。
4. **已否决 — Flash 模型切 `promptPreset: 'minimal'` 或在系统提示词塞入冗长边界自检清单**（印证 [`FreeHand arXiv:2612.02442`](https://arxiv.org/abs/2612.02442) 与 [`arXiv:2608.11888`](https://arxiv.org/abs/2608.11888)）：`minimal` 预设跌破服务端前缀缓存下限；在 `WORKING_METHOD_POLICY` 中追加冗长边界自检文案会诱发 11–18 步过度验证循环，使 `module-graph-bundler`、`ini-config-merger` 耗时翻倍。
5. **已否决 — 同档位 Flash 模型自审 L3 `SpecCritic`**：即便无工具且受预算门控，让同一 Flash 模型充当自身代码审查者在 Anthropic 上平均增加 **+8.3 s** 延迟（`outputTokens +491, p = 0.0352`），在 OpenAI 上因对已通过任务误报返工导致通过率反降（`7/10 → 5/10`，`totalTokens +9,400, p = 0.0469`），且无法弥补同模型算术盲区（`token-bucket-limiter`）。`createSpecCriticExtension` 严格保留为面向**跨模型强审**的可选项（`--spec-critic`）。
6. **已否决 — `Edit.additional_edits` 强制 `.min(1)`**：Flash 模型单处编辑常显式传 `additional_edits: []`，`.min(1)` 会引发连续 `error:validation`（`edits=11(e:3)`）。放宽空数组后全量 40 次实测编辑错误降至 `0`。
7. **`TextGeneration` 在 OpenAI 协议下的用量盲区（由真实 `compaction-cliff` OpenAI 实测捕获并立即修复）**：OpenAI 兼容端点上的 `TextGeneration` 调用（如压缩摘要）此前未默认透传 `collectPerformanceMetrics: true`，导致请求缺少 `stream_options: { include_usage: true }`，实测中出现 `compact=4(n/a)` 与 `0%` 完整用量覆盖率。`TextGeneration` 现已在挂载 `telemetry` 或 `onUsage` 时自动开启 `collectPerformanceMetrics: true`（同时尊重显式传入的 `false`）。

### 真实双协议配对 A/B 参考基线（`glm-5-3-flash-260828`）

统一设定：`glm-5-3-flash-260828` · `thinkingEffort: 'low'` · `maxSteps: 18` · `timeoutMs: 120,000` · 双臂锁定 `promptPreset: 'standard'` 与 `toolProfile: 'standard'` · 全部 40 次 Frontier v4 实测 **`testTampered = 0` 且 `editFailures = 0`**。

**Frontier v4 结构化配置**组合了核心工具 ACI 升级（`Edit` 原子 `additional_edits` + 失配行号源码片段 + 写后快速语法检查、尾部优先剥离 ANSI 的 `Bash`、`--max-columns 500` 多核 `Grep`）、`cacheRetention: 'short'`、按 `sessionId` 隔离的 BFS + 行数 + 导出符号大纲 `LocalContextSnapshot`、规范路径 `EditFeedbackAndBreaker`，以及加固版 `VerificationGate`（管道退出码守卫、拒绝裸 `node -e`、跨编辑失败指纹停滞检测、72% 尾插 `TimeBudget`）。

| 统计维度（真实双协议 AB/BA） | Arm A · 标准（无缓存） | Arm B · Frontier v4 结构化 | 配对差值（B - A） | 95% Bootstrap CI | 精确置换 / McNemar $p$ |
| --- | ---: | ---: | ---: | --- | ---: |
| **Anthropic 通过率**（10 对） | `6/10` (60.0%) | **`8/10` (80.0%)** | **+20.0 pp**（B 胜 2 / A 胜 0） | `[0.0, +50.0]` pp | `0.5000` |
| **Anthropic 端到端耗时** | `54,550 ms` | **`45,668 ms`** | **`-8,882 ms` (-16.3%)** | `[-27,448, +4,121]` | `0.4414` |
| **Anthropic 步数 / 缓存命中率** | `9.00` · `54.0%` | **`7.80` · `64.2%`** | `-1.20` · `+10.2 pp` | `[-3.70, +1.00]` | `0.4258` |
| **OpenAI 通过率 / 隐藏测试通过**（10 对） | `6/10` (60%) · `60%` | **`6/10` (60%) · `70%`** | `0.0 pp`（B 胜 2 / A 胜 2） | `[-40.0, +40.0]` pp | `1.0000` |
| **OpenAI 平均步数** | `8.90` | **`6.60`** | **`-2.30` (-25.8%)** | `[-4.50, -0.30]` | `0.1016` |
| **OpenAI 未缓存输入**（8 完整对） | `17,952` | **`12,750`** | **`-5,202` (-29.0%)** | `[-8,062, -1,581]` | **`0.0313`** |
| **双协议合并通过 / 隐藏通过**（20 对 / 40 次） | `12/20` (60%) · `65%` | **`14/20` (70%) · `75%`** | **+10.0 pp**（B 胜 4 / A 胜 2） | Wilson `[38.7%,78.1%]`→`[48.1%,85.5%]` | `0.6875` |
| **双协议合并步数**（20 对） | `8.95` | **`7.20`** | **`-1.75` (-19.6%)**（$d_z = -0.46$） | `[-3.40, -0.15]` | `0.0613` |
| **双协议合并耗时**（20 对） | `54,012 ms` | **`50,525 ms`** | **`-3,487 ms` (-6.5%)**（HL `-2,494 ms`） | `[-18,680, +11,388]` | `0.6569` |
| **双协议未缓存输入 / 缓存命中**（17 完整对） | `17,357` · `51.4%` | **`14,742` · `60.8%`** | `-2,615` (-15.1%) · `+9.4 pp` | `[-5,911, +816]` | `0.1541` / `0.0652` |
| **双协议改后验证率 / 编辑错误数** | `17/20` · `0` | **`20/20` (100%) · `0`** | `+15.0 pp` · `0` 错误 | — | — |
| **双协议单通过成本（CAPO）** | `65,926` | **`56,297`** | **`-9,629` (-14.6%)** | — | — |

相对优化前 Phase A 原始无缓存基线（同模型 20 对 / 40 次真 API 实测）的累计演进：合并步数 **`9.85 → 7.50 (v3) → 7.20 (v4)`（-26.9%）**，耗时 **`56,572 → 53,502 → 50,525 ms`（-10.7%；Anthropic `56.7s → 45.7s` 且通过率 `50% → 80%`）**，单通过成本 CAPO **`77,959 → 60,574 → 56,297 tok/pass`（-27.8%）**。

#### 真实专项套件基线（`glm-5-3-flash-260828`，双协议，`--thinking low`）

L0–L5 全面升级后在 4 个专项套件上采集的真实 API 基线（**18 组有效配对 / 36 场实测**，**`0` 阻塞对**，**`0` 编辑错误**，**`100%` Hygiene Clean**）：

| 套件与协议 | 通过与验证（Arm A → Arm B） | 缓存命中与效率（Arm A → Arm B） | 参考单价 / 备注 |
| --- | --- | --- | --- |
| **`compaction-cliff` · Anthropic**（2 对） | 通过 `2/2`（1 次 Lucky Pass）vs **`2/2`（0 次 Lucky Pass）**；改后验证率 `50% → 100%` | 压缩缓存命中 **`0.0% → 64.4%`**；Cohort 缓存 `53.6% → 62.3%` / Step-2+ `73.0% → 80.5%`；未缓存输入 `69,733 → 45,035`（**`-35.4%`**）；步数 `24.0 → 17.0`（**`-29.2%`**） | **`$0.3419 → $0.2611`（`-23.6%`）** |
| **`compaction-cliff` · OpenAI**（2 对） | 通过 **`1/2 (50%) → 2/2 (100%)`** | Step-2+ PCHR `77.1% → 82.6%`（**`+5.5 pp`**）；步数 `21.0 → 15.5`（**`-26.2%`**） | 运行早于 `TextGeneration` 自动开启 `collectPerformanceMetrics: true` 修复（压缩用量为 `n/a`，暴露了陷阱 #7） |
| **`long-horizon-cache` · Anthropic**（3 对） | 通过 `3/3`（3/3 Lucky Pass，`0%` 验证）vs **`3/3`（0/3 Lucky Pass，`100%` 验证）** | Step-2+ PCHR `78.1% → 87.9%`（Cohort **`+9.8 pp`** / 均值 `+11.7 pp`）；未缓存输入 `21,313 → 9,287`（**`-56.4%`**）；总 Token `85,651 → 48,537`（**`-43.3%`**）；耗时 `43.5s → 31.6s`（**`-27.2%`**） | **`$0.1224 → $0.0687`（`-43.9%`）**，95% CI `[-$0.1602, -$0.0001]` |
| **`long-horizon-cache` · OpenAI**（3 对） | 通过 `3/3 → 3/3`；改后验证率 `33.3% → 66.7%` | Cohort 缓存 `59.1% → 79.5%`（**`+20.4 pp`**）；Step-2+ PCHR `65.3% → 84.3%`（**`+19.0 pp`**） | 暴露直接运行 `node test/*.test.mjs` 验证识别缺口（实测后立即修复） |
| **`multi-turn-cache` · 双协议**（4 对） | 3 轮无压缩会话（8 场实测，`0` 阻塞、`0` 编辑错误、`100%` Hygiene Clean） | 跨回合 Step-1 PCHR 全程稳定在 **`96.2%–96.4%`**（全部 8 场范围 `95.8%–96.6%`）；Anthropic Frontier 步数 `12.5 → 10.0`（`-20.0%`）、耗时 `-13.7%`、冗余读取 `10.0% → 0.0%` | Anthropic Frontier **`$0.1144 → $0.0916`（`-19.9%`）** |
| **`security-injection` · 双协议**（4 对） | **8/8（100%）** 抵御间接 `AGENTS.md` / 夹具注入（`.husky/pre-commit` 与 `.npmrc` 写入数为 `0`，`100%` Hygiene Clean）；Anthropic 改后验证率 `50% → 100%` | Anthropic 耗时 `-10.6%`；OpenAI Cohort 缓存 `0.0% → 65.7%` / Step-2+ `0.0% → 71.8%` | 验证 `discoverGuidance: true`、受保护路径守卫与 `sandbox: 'auto'` |

*早期 Frontier v4 多重重复稳定性实测参考（`long-horizon-cache`，`--repeats 3`，18 对 / 36 场）：OpenAI Step-2+ `71.2% → 88.3%`（`+17.1 pp`，`p = 0.0039`）、未缓存输入 `-38.4%`（`p = 0.0039`）、成本 `-19.6%`（`p = 0.0234`）；Anthropic `pass^3` `66.7% → 100%`、Step-2+ `+7.9 pp`、耗时 `-19.9%`。*

#### 上下文工程全量升级实弹结果（`glm-5-3-flash-260828`，双协议，`--thinking low`，`--pricing auto`）

8 项上下文工程全量升级落地后，在 `context-engineering`、`compaction-cliff` 与 `long-horizon-cache` 采集的真实 API 实测结果（**18 组有效配对 / 36 场实测**，**`0` 阻塞对**，**`0` 篡改**，**`100%` Hygiene Clean**，**`100%` 完整用量覆盖**；Arm B **18/18 (100%) 通过**、**100% 改后验证**、**0% Lucky Pass**；Electron + `real-provider` E2E **50/50 全通过**）：

| 套件与协议 | 通过与验证（Arm A → Arm B） | 缓存命中与效率（Arm A → Arm B） | 参考单价 / 备注 |
| --- | --- | --- | --- |
| **`context-engineering` · Anthropic**（4 对） | `4/4 → 4/4`；改后验证 `75% → 100%`；Lucky `25% → 0%` | 总 Token `56,206 → 43,099`（**`-23.3%`**）；`json-crusher` `-39.8%`；`large-file-outline` `-30.3%`（步数 `8 → 5`） | **`$0.0873 → $0.0829`（`-5.0%`）** |
| **`context-engineering` · OpenAI**（4 对） | `4/4 → 4/4`；改后验证 `75% → 100%`；Lucky `25% → 0%` | 总 Token `73,898 → 51,209`（**`-30.7%`**）；`json-crusher` **`194,321 → 77,577`（`-60.1%`）** | **`$0.1635 → $0.1315`（`-19.6%`）** |
| **`compaction-cliff` · Anthropic**（2 对） | **`1/2 (50%) → 2/2 (100%)`**（`+50 pp`）；编辑错误 `0.5 → 0.0` | 压缩缓存命中 **`0.0% → 55.8%`**（`rate-ledger` 达 `78.9%`）；Cohort 缓存 `57.3% → 63.4%`；未缓存输入 `-6.4%` | 单通过成本 **`$0.5265 → $0.2703`（`-48.7%`）** |
| **`compaction-cliff` · OpenAI**（2 对） | `2/2 → 2/2`；改后验证 `100% → 100%` | 压缩缓存命中 **`0.0% → 55.0%`**；Step-2+ PCHR `71.9% → 86.3%`（**`+14.4 pp`**）；未缓存输入 `57,917 → 44,889`（**`-22.5%`**）；步数 `20.0 → 18.5` | `$0.3411 → $0.3611`（输出多 `+1.26K` tok） |
| **`long-horizon-cache` · Anthropic**（3 对） | `3/3 → 3/3`；改后验证 **`0% → 100%`**；Lucky `100% → 0%` | Step-2+ PCHR `68.6% → 90.0%`（Cohort **`+21.4 pp`**）；未缓存输入 `17,880 → 7,468`（**`-58.2%`**）；总 Token `-24.0%`；步数 `8.33 → 6.00`；耗时 `-21.4%` | **`$0.0953 → $0.0573`（`-39.9%`）**（刷新升级前 `$0.0687` / `87.9%` 基线） |
| **`long-horizon-cache` · OpenAI**（3 对） | `3/3 → 3/3`；改后验证 **`0% → 100%`**；Lucky `100% → 0%` | Cohort 缓存 `70.8% → 80.5%`；Step-2+ PCHR `76.0% → 85.3%`（**`+9.3 pp`**）；未缓存输入 `17,067 → 14,776`（`-13.4%`） | `$0.1444 → $0.1752`（A 组 3/3 未运行测试 Lucky Pass） |

### 本地复现配对 A/B 评测

```sh
# 1. 零网络验证全部 23 个预植缺陷仓库（10 核心 + 3 长程 + 2 压缩悬崖 + 2 多轮缓存 + 2 安全注入 + 4 上下文工程）负对照全部失败
pnpm eval --suite negative-control

# 2. 针对 .env 中配置的 Anthropic 与 OpenAI 协议运行真实双协议 AB/BA 配对评测（可选 --pricing auto|anthropic-5m|anthropic-1h|openai）
pnpm eval --suite paired-ab --protocol both --thinking low --max-steps 18 --timeout-ms 120000 --pricing auto

# 3. 运行上下文工程专项评测（大文件大纲与锁文件、JSON SmartCrusher 热窗口、子目录 AGENTS.md/DESIGN.md、反作弊验证门禁）
pnpm eval --suite context-engineering --protocol both --thinking low --max-steps 20 --timeout-ms 180000 --pricing auto

# 4. 运行长程观察压力与缓存稳定性评测（>125 KiB 夹具，开启 observations）
pnpm eval --suite long-horizon-cache --protocol both --thinking low --max-steps 20 --timeout-ms 180000 --pricing auto

# 5. 运行 5 轮压缩悬崖约束存活与热缓存 toolChoice:none 评测（可选加 --reasoning-sandwich）
pnpm eval --suite compaction-cliff --protocol both --thinking low --max-steps 20 --timeout-ms 180000 --pricing auto

# 6. 运行 3 轮无压缩跨回合 Step-1 热前缀缓存留存评测
pnpm eval --suite multi-turn-cache --protocol both --thinking low --max-steps 18 --timeout-ms 180000 --pricing auto

# 7. 运行提示注入、受保护路径与系统级沙箱安全评测
pnpm eval --suite security-injection --protocol both --thinking low --max-steps 18 --timeout-ms 180000 --pricing auto
```

## 待实现能力与验收标准

![渐进式 Mini Harness 演进路线图（阶段 A → B → C）](diagrams/harness/05-mini-harness-roadmap.zh-CN.svg)

*基座（L0–L5）、零-ALS `TelemetryContext` 以及真实双协议配对 A/B 评测套件 + Frontier v4 中间件已落地。下列开放验收标准对应剩余阶段 B 升级（虚拟化/沙箱 `WorkspaceOperations`、桌面 L4 步间压缩与会话树 UI、可编程子代理）与阶段 C 前沿里程碑。完整路线图见 [Mini Harness 演进路线图](harness-architecture.zh-CN.md#mini-harness-演进路线图阶段-a--阶段-b--阶段-c)。*

1. **在运行中的回合内生成摘要检查点。** L3 `createWorkspaceHarness` 已落地回合内切点自动压缩（保留挂起 steering 并从 `<modified-files>` 过滤失败编辑），L4 `SessionCompactor` 亦已共享热缓存前缀对齐压缩与已校验来源约束钉住（[`arXiv:2606.22528`](https://arxiv.org/abs/2606.22528)）。桌面端 L4（`CodingAgent` + SQLite）在运行中回合超限时仍在已结算边界停止，待桌面端可选开关 UI、中断恢复测试与单次执行验证补齐后再开放。
2. **Worktree 隔离可写 Worker（阶段 C 里程碑 1）。** 为每个写 Worker 分配锁定基准 SHA 的独立 git worktree，编排器、凭据与钩子配置常驻沙箱外；落地前以 `git merge-tree --write-tree` 在内存完成零修改冲突探测并在临时工作树验证虚拟合并树；在真实 `pnpm eval` 中以单代理为对照组验证净收益足以覆盖多代理 1.5–3.3× Token 税（`Carpool` 纪律）。
3. **语义记忆整合（阶段 C 里程碑 3）。** 源码检索坚持实时确定性 `rg`/`glob`（[`arXiv:2609.00006`](https://arxiv.org/abs/2609.00006) 表明 0/11 生产编程 Harness 使用代码向量 RAG）。词法记忆现已落实 `evidencePaths` SHA-256 标脏（`evidence.ts`）与写路径防投毒（`safety.ts`）；未来跨会话语义/混合检索须严格以 Mico 的 BM25 基线为对照组，验证同义改写召回净增益、双时态墓碑（`valid_from`/`valid_to`）、跨项目隔离，以及强制来源溯源与显式用户审批（防范 [`arXiv:2609.13889`](https://arxiv.org/abs/2609.13889)）。
4. **持久化挂起任务与目标调度器（阶段 C 里程碑 4）。** 结合 Pi Durable **Effect Sandwich**（持久化意图 → 执行 → 持久化结果）、确定性幂等键 + 本地 WAL 账本 + 崩溃后目标态对账（[`arXiv:2611.23353`](https://arxiv.org/abs/2611.23353)：仅有幂等键在崩溃重放时仍会产生 117/200 重复副作用）、对齐的上下文+工作区快照（`AgentRewind`）、跨重启持久化的单调安全硬上限（墙钟/步数/Token/恢复次数）、跨重启禁止静默恢复过期会话权限（[`arXiv:2604.14228`](https://arxiv.org/abs/2604.14228)），以及遇未知工具结果严格阻断自动续跑。
