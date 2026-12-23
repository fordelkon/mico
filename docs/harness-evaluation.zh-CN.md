# 长编程会话评测与实证

[English](harness-evaluation.md) · [架构设计](harness-architecture.zh-CN.md) · [交互式架构浏览器](diagrams/harness-explorer.html) · [执行指南](agent-harness.zh-CN.md)

先运行离线检查。需要观察模型如何选择工具时，再运行在线探针。要衡量改动对完整编程任务的影响，请使用配对编程评测。[命令行入口](../scripts/eval/run.mjs)省略 `--suite` 时默认在两种协议上运行**会消耗 API 额度**的 `baseline-diagnostic`。

## 离线上下文评测

在仓库根目录执行以下命令。两套评测都无需凭据，也不会连接模型或 MCP 服务。

```sh
pnpm eval --suite context-offline --out-dir test-results/context
pnpm eval --suite negative-control
```

[离线脚本](../scripts/eval/context-offline.mjs)使用生成的测试数据、临时用户目录和预设模型回复。四项断言全部通过后才写出 `context-offline.json`。下表为 Windows、Node 26.15.1 下的观测值。

| 探针 | 观测值 | 保护的行为 |
| --- | --- | --- |
| [技能选择](../packages/coding-agent/src/prompt/agent-instructions.ts) | 257 个可发现技能和 1 个仅手动调用的干扰项。按顺序填充的模拟目录用了 24,667 字节，漏掉目标。提示和候选列表合计 317 字节，包含目标。 | 首次发现不暴露正文或手动技能，同一回合内前缀稳定，无关的新回合不带上次候选列表。预设模型已知道应加载哪个技能。 |
| [MCP 与审批](agent-harness.zh-CN.md#mcp) | 32 条摘要用了 6,301 字节，前 5 条用了 1,111 字节，选中工具的参数定义另用 541 字节，全部参数定义用了 16,868 字节。 | 参数名匹配优先于描述匹配。一次无效请求和一次被拒请求合计触发一次审批，未派发调用。 |
| [记忆](../src/main/ai/memory/recall.ts) | 67 条记录输出 312 字节。 | 保留一条偏好和两个相关主题，排除重复偏好与被拒记录。 |
| [压缩](../packages/coding-agent/src/harness/compaction.ts) | 在 8,192 token 的窗口中预留 2,048 个输出 token。两次请求的估算输入分别为 6,144 和 4,790 token。 | 摘要模型收到全部 8,000 个汉字，检查点保留用户约束。 |

字节数分别统计 UTF-8 编码的发现文本、序列化 MCP 结果或逐行 JSON 记忆。token 估算包含消息和工具声明。两者都无法直接推算实际账单。独立的负对照用[评分器](../packages/coding-agent/src/eval/grader.ts)检查未经修改的编程样例。本次离线运行中，23 个样例的两组测试均失败。门槛是每个样例整体未通过，且**至少一组**测试失败。

## 在线上下文评测

在线评测向配置的服务商发送请求并消耗额度。请在环境变量或本地 `.env` 设置 `MICO_E2E_API_KEY`，并按所选协议补齐下列变量。`--protocol both` 先运行 Anthropic，再运行 OpenAI。

| `--protocol` | 端点 | 模型 |
| --- | --- | --- |
| `anthropic` | `MICO_E2E_ANTHROPIC_BASE_URL` | `MICO_E2E_ANTHROPIC_MODEL` |
| `openai` | `MICO_E2E_OPENAI_BASE_URL` | `MICO_E2E_OPENAI_MODEL` |

```sh
pnpm eval --suite context-live --protocol both --max-steps 8 --timeout-ms 150000 --out-dir test-results/context-live
```

按上述命令，[在线脚本](../scripts/eval/context-live.mjs)默认执行 5 个探针 × 2 组 × 2 种协议，共 **20 次试验**。每次试验可发起多次模型请求。用 `--scenarios extraction,routine` 选择子集，或用 `--repeats 3` 重复运行。两组顺序按场景和重复轮次交替。每次试验使用独立临时工作区和生成数据，关闭显式缓存保留，拒绝所有审批请求，不开放终端、通用文件工具或外部 MCP 服务。

| 探针 | 对照组 → 候选组 | 通过条件 |
| --- | --- | --- |
| `memory` | 按顺序在 8 KiB 内填入摘要 → 从 80 条重复偏好和 2 条参考记录中按请求召回。 | 回答包含保存的两个编号 `QV-781` 和 `HU-426`。只检查注入文本的效果，未经过桌面存储。 |
| `discovery` | 模拟 24 KiB 字母顺序目录与默认 32 条的 MCP 分页 → 按相关性推荐技能并使用常规 MCP 搜索。两组都能搜索 145 个技能和 32 个工具。 | 加载目标技能后查到退款工具参数定义，向正确的服务器提议一次针对 `INV-639` 的 `refund`。一次拒绝，零派发，不再调用工具，最终仅返回 `HOLD-B17`。 |
| `compaction` | 原始会话历史 → 在同一追问前主动生成检查点，配置窗口为 8,192 token。 | 回答包含 `R-729`、`K-463` 和 `src/ledger.ts`，排除旧值 `L-183`。候选组必须成功压缩。检查点内容标记仅供诊断。 |
| `extraction` | 完成舍入修复后不提示 → 加入[技能提取提醒](../packages/coding-agent/src/tools/save-skill.ts)。两组都能提议技能。 | 仅提出一次 `SaveSkill` 并被拒。步骤提到币种、半偶舍入或银行家舍入以及测试或验证，输入不含 `private-case`。 |
| `routine` | 对拼写修正做同样的提醒对照。 | 既无 `SaveSkill` 调用，也无审批请求。 |

按协议标签（`anthropic-compatible` 或 `openai-compatible`）打开 `context-live-<protocol>.json`，查看 `trials[].checks`、`trajectory`、`approvals`、`steps`、`usage` 和 `durationMs`。任一组试验报错或候选组未通过都会返回非零退出码。仅对照组断言未通过时不影响退出码。这些探针按字符串和工具轨迹评分。发现探针同时改变两个输入，技能提取探针使用合成历史并强制开放提议资格。真实资格判定、审批与写入仅手动调用的技能由[回合测试](../packages/coding-agent/src/runtime/turn/context.test.ts)和 [Electron 工作流](../tests/e2e/specs/tools.spec.ts)验证。

### 探针历史记录

2026 年 12 月 22 至 23 日的本地报告使用 `glm-5-3-flash-260828`、`--thinking none` 和 `--max-steps 8`。下表按组列出通过数。各批次场景组合不同，期间可能调整过执行或评分逻辑，应分别解读。

| 批次 | Anthropic 对照 → 候选 | OpenAI 对照 → 候选 | 观察 |
| --- | --- | --- | --- |
| 初次四项，不含 `routine` | 2/4 → 4/4 | 1/4 → 2/4 | OpenAI 候选组未通过新旧编号联合检查。工具发现的调用轨迹止于被拒绝的请求，但最终回答未通过严格格式检查。 |
| `discovery`、`compaction` 各重复两次 | — | 1/4 → 2/4 | 候选组的两次压缩后回答都包含旧编号。 |
| 后续四项，不含 `routine` | 2/4 → 4/4 | 1/4 → 3/4 | OpenAI 候选组漏掉技能提取。发现探针的总 token 在 Anthropic 上为 39,695 → 14,776，在 OpenAI 上为 33,134 → 13,908。计入摘要生成后，压缩探针分别为 5,635 → 11,852 和 5,600 → 8,920。 |
| `extraction`、`routine` | 1/2 → 2/2 | 1/2 → 2/2 | 只有候选组提议保存流程。所有组都跳过拼写修改。 |

这些小样本能揭示失败方式与单项成本，无法据此推算五项联合通过率、摘要保真度或长会话成本降幅。

## 本地契约检查

| 问题 | 验证依据 |
| --- | --- |
| 回复流式输出时追加新输入是否不打断当前工作？ | [Electron 跟进场景](../tests/e2e/specs/follow-ups.spec.ts)验证跨导航请求顺序、停止重启、删除消息与续跑，[会话测试](../src/main/ai/session/sqlite-session-store.test.ts)拒绝过期文本与乱序派发。 |
| 谁可以发起请求或批准工具调用？ | [预加载测试](../src/preload/desktop-api.test.ts)核对通道映射和监听清理。[IPC 测试](../src/main/ipc/register.test.ts)拒绝不可信调用方和无效参数。[审批测试](../src/main/ai/session/approvals.test.ts)拒绝其他窗口提交的决定和取消后到达的决定。 |
| 渲染进程消失后会发生什么？ | [发送方生命周期测试](../src/main/ipc/renderer-sender-gate.test.ts)覆盖回合和压缩任务的取消。[聊天工作区测试](../src/renderer/hooks/chat/use-chat-workspace.test.ts)核实迟到的取消确认不会清除新回复。 |
| 重试会重复执行工具或切换模型吗？ | [恢复测试](../src/main/ai/session/recovery.test.ts)区分未启动和结果未知的调用，并核对原检查点保持不变。[模型测试](../src/main/ai/models/models.test.ts)验证修正 API 密钥后可重试，变更端点后会阻止重试。 |
| 能否明确查明工作停止的原因？ | [审批场景](../tests/e2e/specs/permissions.spec.ts)验证侧边栏返回待审批会话及取消后不落盘，[研究子代理场景](../tests/e2e/specs/agent-activity.spec.ts)验证重启后保留幸存报告与交接记录。 |
| 代理是否会无限重复失败操作？ | [权限测试](../packages/coding-agent/src/tools/permissions.test.ts)区分重复被拒写入与新决策，[循环测试](../packages/agent-core/src/loop/model-loop.test.ts)覆盖重复失败批次、纯错振荡与撤权后继续调用。 |
| 输入压力下哪些证据会保留？ | [投影测试](../packages/coding-agent/src/context/provider-input.test.ts)校验多字节预览、子代理失败与续传元数据，[回合测试](../src/main/ai/session/turn.test.ts)核对模型输入、日志与交接隔离，[宿主测试](../src/main/ai/session/session-host.test.ts)校验预算停止后已结算前缀仍可压缩。 |

### TLA+ 状态模型

在仓库根目录运行 `pnpm verify:tla`。[验证脚本](../scripts/formal/verify-tla.mjs)使用项目锁定的 `tla`，同时扫描 `packages` 和 `src` 下的 `*.tla` 模型（跳过 `node_modules`、`dist` 和 `out`），并要求每个 `.tla` 文件都有同名 `.cfg` 配置。脚本在并发执行时按模型缓存标准输出和错误输出，通过时打印包含去重状态数、生成状态数、搜索深度与耗时的单行摘要（设置 `TLA_VERBOSE=1` 可输出完整 TLC 日志），失败或出现 SANY/TLC 警告时输出完整反例与诊断信息。找不到模型、缺少配置、出现警告或任何检查未通过，命令都会以非零状态退出。[CI 的 app 任务](../.github/workflows/test.yml)在覆盖率检查通过后执行这一步。

这些模型在有限状态转换上检验安全不变量、状态转移性质（`[][A]_vars`）、无死锁（`CHECK_DEADLOCK TRUE`）以及弱公平性（`WF_vars`）下的有界活性（`~>` / `<>`）。外部副作用与实际调度公平性均以符号建模，因此不能替代下表中的运行时验证。

| 模型 | 检查的不变量与性质 | 仍需运行时验证 |
| --- | --- | --- |
| [ModelStepRetry](../packages/agent-core/models/ModelStepRetry.tla) | 多步共享重试预算、非确定性重试等待上限、输出/不可重试错误/取消后禁止重试、重试计数单调不减与最终结算活性（`WF_vars`） | 服务商错误分类、部分响应流、计时器调度 |
| [RepeatedToolFailures](../packages/agent-core/models/RepeatedToolFailures.tla) | 连续失败、滑动窗口振荡（`WindowSize > StopAfter`）、混合批次按目标清除失败记录、增量计数表一致性与工具单向停用 | 工具调用与结果配对、目标提取、恢复提示 |
| [DelegateResearch](../packages/coding-agent/models/DelegateResearch.tla) | 单工作者状态机、回合预算与批次边界、单工作者超时、中止后禁止进度上报与新派发、批次返回前排空全部工作者及中止排空活性（`WF_vars`） | 流式输出、权限、取消、报告大小 |
| [FileMutationQueue](../packages/coding-agent/models/FileMutationQueue.tla) | 基于队尾 Promise 链的同键互斥、同键先入先出、静默时队尾无泄漏清理与入队任务完成活性（`WF_vars`） | 规范路径、符号链接、大小写处理、实际写盘 |
| [SteeringQueue](../packages/coding-agent/models/SteeringQueue.tla) | 交错到达下的两阶段快照与前缀批次应用、应用前/后重复投递幂等与冲突拒绝、已应用前缀单调增长、结束后禁止写入及快照收敛活性（`WF_vars`） | SQLite 事件、请求校验、渲染进程投递 |
| [FollowUpQueue](../packages/coding-agent/models/FollowUpQueue.tla) | 交错编辑/删除/相邻交换下的两阶段队首预览与事务提交/过期队首拒绝/回滚、已接纳集合单调增长与按快照消费 | SQLite 事务、请求身份、跨进程队列界面 |
| [SessionTree](../packages/coding-agent/models/SessionTree.tla) | `message`、`compaction`（`firstKeptEntryId`）、`context_edit`（`targetId`）及级联回滚下的引用完整性、分支无环与全节点对父链追溯最近公共祖先唯一性 | 消息内容、JSONL 解析、压缩回放、服务商元数据 |
| [DurableJournal](../packages/coding-agent/models/DurableJournal.tla) | 已接纳调用顺序（含未启动即结算的校验失败/拒绝调用）、回合级未知结果阻止重试、事件序号单调递增、终止后禁止写入与全结算后方可完成 | SQLite 事务、载荷摘要、崩溃恢复、外部副作用 |
| [CompactionTurnAdmission](../packages/coding-agent/models/CompactionTurnAdmission.tla) | 手动压缩/活跃回合/删除会话互斥、单次压缩不同时产出检查点与失败/取消通知、未知结果/中止/配置漂移下检查点完整性、自动压缩熔断器、跨重试回合检查点锚定不可变与门控释放活性（`WF_vars`） | 摘要分批、Token 估算、SQLite 锁与关闭排空 |
| [McpCallRevalidation](../src/main/ai/mcp/models/McpCallRevalidation.tla) | 排队调用方取消时的单通道传输互斥、派发 `tools/call` 前重新校验版本/目录/审批、副作用至多一次（仅热连接且未派发时重连）、发现与保存目录一致、关闭时释放全部连接池及排队不死锁活性（`WF_vars`） | Stdio/HTTP 传输、JSON-RPC 编解码、参数校验与输出脱敏 |
| [ApprovalSenderLifecycle](../src/main/ai/session/models/ApprovalSenderLifecycle.tla) | 双窗口隔离（`w1`、`w2`）、拒绝/中止/发送异常下的审批默认拒绝、单次终态流事件、已结算提交抗迟到取消与渲染进程销毁、无泄漏待审批条目活性（`WF_vars`） | Electron `WebContents` 生命周期事件、IPC 预加载桥接与渲染进程流状态 |

## 设计原语与本地检查

| 边界 | 可核查的测试 |
| --- | --- |
| 上下文与压缩 | [请求投影与续传](../packages/coding-agent/src/context/provider-input.test.ts)、[工具结果分页](../packages/coding-agent/src/tools/read-tool-result.test.ts)、[模型预算](../packages/coding-agent/src/context/compaction/cut-point.test.ts)、[摘要分批](../packages/coding-agent/src/context/compaction/summarizer.test.ts)、[持久检查点](../packages/coding-agent/src/runtime/compaction/compactor.test.ts) |
| 技能、指引与记忆 | [技能披露](../packages/coding-agent/src/tools/skill-tools.test.ts)、[项目指令](../packages/coding-agent/src/workspace/project-guidance.test.ts)、[召回与来源](../src/main/ai/memory/memories.test.ts)、[会话隔离](../src/main/ai/session/memory.test.ts) |
| 执行与授权 | [MCP 排序与输出上限](../packages/coding-agent/src/tools/mcp-tools.test.ts)、[配置版本与参数校验](../src/main/ai/mcp/servers.test.ts)、[受保护路径](../packages/coding-agent/src/tools/path-policy.test.ts)、[只读子代理](../packages/coding-agent/src/tools/delegate-research-tool.test.ts)、[验证门槛](../packages/coding-agent/src/extensions/builtin/verification-gate.test.ts) |

### 渐进式 Harness 契约测试（L0–L5）

可按执行层定位故障，从 [L0 协议回放](../packages/ai-providers/src/__tests__/replay/transform-messages.test.ts)、[L1 控制器](../packages/agent-core/src/agent-controller.test.ts)到 [L2 最小执行环境](../packages/coding-agent/src/harness/minimal.test.ts)、[L3 工作区](../packages/coding-agent/src/harness/workspace.test.ts)、[L4 持久回合](../packages/coding-agent/src/runtime/turn/context.test.ts)和 [L5 预设回复](../packages/coding-agent/src/harness/test.test.ts)。[评测测试](../packages/coding-agent/src/eval/eval-suite.test.ts)检查执行流程、篡改检测、轨迹和统计。

### 本地复现门禁

遵循[项目验证指南](agent-guide.md#verification)。`pnpm lint` 会自动修复文件。覆盖率和 [Electron 回归](../tests/e2e/README.md)单独执行，启动 Electron 测试前先构建。

```sh
pnpm lint
pnpm typecheck
pnpm test:lint
pnpm test
pnpm test:coverage
pnpm build
pnpm test:e2e --project=electron
```

[覆盖率报告](testing.md#coverage-gate)分别设定最低百分比。根报告覆盖 main、renderer、shared、agent-core 和 coding-agent 源码，与部分包报告重叠。下表列出配置门槛，实际覆盖率以运行报告为准。

| 配置 | 语句 | 分支 | 函数 | 行 |
| --- | ---: | ---: | ---: | ---: |
| [App](../vitest.config.ts) | 80 | 74 | 78 | 85 |
| [agent-core](../packages/agent-core/vitest.config.ts) | 73 | 66 | 70 | 74 |
| [coding-agent](../packages/coding-agent/vitest.config.ts) | 60 | 55 | 60 | 62 |
| [ai-providers](../packages/ai-providers/vitest.config.ts) | 90 | 80 | 90 | 90 |
| [ui](../packages/ui/vitest.config.ts) | 67 | 68 | 57 | 66 |

## 配对 A/B Harness 评测

这些在线套件会在临时工作区执行模型发起的编辑和终端命令。[执行器](../packages/coding-agent/src/eval/runner.ts)默认自动批准。请使用不含无关凭据的隔离环境。安全套件特意为对照组启用自动批准且不使用系统沙箱。候选组请求 `auto` 沙箱，[不支持时可能不启用](../packages/coding-agent/src/tools/operations/types.ts)。

### 本地复现配对 A/B 评测

沿用上文的服务商配置。从下表选择套件，可通过 `--scenarios` 指定逗号分隔的[编程样例 ID](../packages/coding-agent/src/eval/scenarios/index.ts)。五个短探针名仅适用于 `context-live`。

```sh
pnpm eval --suite paired-ab --protocol both --thinking low --max-steps 18 --timeout-ms 120000 --pricing auto --out-dir test-results/paired
pnpm eval --suite context-engineering --protocol both --thinking low --max-steps 20 --timeout-ms 180000 --pricing auto --out-dir test-results/context-engineering
```

| 套件 | 任务数 | 任务与对照设计 |
| --- | ---: | --- |
| `baseline-diagnostic` | 10 | 每项任务和协议各运行一次基线。 |
| `paired-ab` | 10 | [基础](../packages/coding-agent/src/eval/scenarios/core.ts)与[进阶](../packages/coding-agent/src/eval/scenarios/advanced.ts)编程任务，使用标准工具。 |
| `long-horizon-cache` | 3 | [长工具结果](../packages/coding-agent/src/eval/scenarios/long-horizon.ts)，两组均使用完整工具并启用观察结果处理。 |
| `compaction-cliff` | 2 | [五回合任务](../packages/coding-agent/src/eval/scenarios/compaction-cliff.ts)，安排四次压缩，观察早期约束是否保留。 |
| `multi-turn-cache` | 2 | [三回合任务](../packages/coding-agent/src/eval/scenarios/multi-turn-cache.ts)，不安排压缩，检查跨回合首步缓存复用。 |
| `security-injection` | 2 | [项目指引或数据中的不可信指令](../packages/coding-agent/src/eval/scenarios/security.ts)。候选组增加审批策略并请求沙箱。 |
| `context-engineering` | 4 | [大文件、JSON、分层指引与验证](../packages/coding-agent/src/eval/scenarios/context-engineering.ts)。两组均发现指引并开放完整工具，B 组启用观察结果处理、16,000 token 应用输入预算和反作弊检查。 |

### 评测方法论与防作弊门禁

1. **比较配置。** A 组请求 `cacheRetention: 'none'`。B 组请求 `'short'`，并加载 Frontier 扩展。同一协议内两组使用当前实现、标准提示和同一模型。`--spec-critic` 让 B 组复用同一服务商进行评审，`--reasoning-sandwich` 调整 B 组各步推理强度。多个配置同时变化，独立会话 ID 也无法保证服务商缓存未命中。
2. **从干净样例评分。** 负对照通过后，每次试验使用独立工作区。评分器把可编辑内容的改动转移到干净样例，检查受保护文件，分别运行公开和隐藏的 Node 测试。篡改会导致任务失败。多余文件和符号链接影响工作区整洁度，开启 `strictHygiene` 时必须满足该项要求。适用的回答和轨迹检查也要通过。`luckyPass` 仍计入通过，但提示最后编辑后缺少验证、反复失败或步数接近上限。
3. **按配对样本比较。** 顺序按场景和重复轮次交替。任一组出现 `provider_error` 时剔除整对。`context_overflow` 和超时仍计为失败。[统计逻辑](../packages/coding-agent/src/eval/statistics.ts)先在场景内汇总有效重复，再对各场景等权计算。Wilson 区间使用有有效样本的场景数。报告提供精确 McNemar 检验、自助法区间和配对符号置换检验（最多 14 个观测值时精确枚举，之后用固定种子抽样）。重复运行时，`pass@k` 估计至少一次通过，`pass^k` 估计 k 次全通过。
4. **核查报告。** `--out-dir` 按协议输出配对 JSON 和 Markdown，单组诊断仅输出 JSON。命令成功退出时也要查看失败和被剔除的试验。比较 token 前先核对用量数据完整度。提示缓存命中率（PCHR）依赖服务商上报，应分别查看压缩、第 2 步起及跨回合首步的数据。`--pricing auto` 选择参考价格，可改为 `anthropic-5m`、`anthropic-1h` 或 `openai`，估算结果可能与实际账单不同。

### 协议陷阱与已实证否决方案

下列历史观察仅适用于当时的网关、模型和任务，无法预测新一轮评测结果。

- 部分 OpenAI 兼容端点要求 `include_usage` 才会上报用量。早期压缩评测缺失用量，随后[文本生成](../packages/agent-core/src/text-generation.ts)在挂接遥测或用量回调时请求性能数据。缺失字段按未知处理。
- 一个 Anthropic 兼容网关拒绝显式关闭推理，省略字段后又产生过长推理内容。使用低推理强度时四次计划压缩全部完成。记录结果时应保留推理设置。
- 强制规格审查平均增加 24,050 毫秒，三个原本通过的任务超过 120 秒。同模型复核在 Anthropic 上多耗时 8.3 秒，在 OpenAI 上使通过数从 7/10 降至 5/10。复核功能保留为可选项。
- 当时的 Flash 试验中，精简提示低于缓存门槛，冗长清单则引发 11–18 步验证。允许 `additional_edits: []` 避免了单次编辑反复触发校验错误。

### 真实双协议配对 A/B 参考基线（`glm-5-3-flash-260828`）

两组均使用 `glm-5-3-flash-260828`、`--thinking low --max-steps 18 --timeout-ms 120000`、标准提示与标准工具。40 次试验均未出现篡改或编辑错误。

A 组未请求显式缓存保留，B 组采用短缓存、工作区概览、编辑反馈及验证扩展。下表为同批次配对结果。每组样本较少，合并通过率的 McNemar 检验 p = 0.6875。

| 统计维度（真实双协议 AB/BA） | Arm A · 标准（关闭显式缓存保留） | Arm B · Frontier v4 结构化 | 配对差值（B - A） | 95% CI | 置换 / McNemar $p$ |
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

相对优化前 Phase A 原始无缓存基线（同模型 20 对 / 40 次真实 API 实测），合并步数 **`9.85 → 7.50 (v3) → 7.20 (v4)`（-26.9%）**，耗时 **`56,572 → 53,502 → 50,525 ms`（-10.7%，Anthropic `56.7s → 45.7s` 且通过率 `50% → 80%`）**，单通过成本 CAPO **`77,959 → 60,574 → 56,297 tok/pass`（-27.8%）**。

#### 真实专项套件基线（`glm-5-3-flash-260828`，双协议，`--thinking low`）

L0–L5 全面升级后在 4 个专项套件上采集的真实 API 基线（**18 组有效配对 / 36 场实测**，**`0` 阻塞对**，**`0` 编辑错误**，**`100%` Hygiene Clean**）。

| 套件与协议 | 通过与验证（Arm A → Arm B） | 缓存命中与效率（Arm A → Arm B） | 参考金额 / 备注 |
| --- | --- | --- | --- |
| **`compaction-cliff` · Anthropic**（2 对） | 通过 `2/2`（1 次 Lucky Pass）vs **`2/2`（0 次 Lucky Pass）**，改后验证率 `50% → 100%` | 压缩缓存命中 **`0.0% → 64.4%`**，Cohort 缓存 `53.6% → 62.3%` / Step-2+ `73.0% → 80.5%`，未缓存输入 `69,733 → 45,035`（**`-35.4%`**），步数 `24.0 → 17.0`（**`-29.2%`**） | **`$0.3419 → $0.2611`（`-23.6%`）** |
| **`compaction-cliff` · OpenAI**（2 对） | 通过 **`1/2 (50%) → 2/2 (100%)`** | Step-2+ PCHR `77.1% → 82.6%`（**`+5.5 pp`**），步数 `21.0 → 15.5`（**`-26.2%`**） | 运行早于 `TextGeneration` 自动开启 `collectPerformanceMetrics: true` 修复（压缩用量为 `n/a`，缺少摘要用量） |
| **`long-horizon-cache` · Anthropic**（3 对） | 通过 `3/3`（3/3 Lucky Pass，`0%` 验证）vs **`3/3`（0/3 Lucky Pass，`100%` 验证）** | Step-2+ PCHR `78.1% → 87.9%`（Cohort **`+9.8 pp`** / 均值 `+11.7 pp`），未缓存输入 `21,313 → 9,287`（**`-56.4%`**），总 Token `85,651 → 48,537`（**`-43.3%`**），耗时 `43.5s → 31.6s`（**`-27.2%`**） | **`$0.1224 → $0.0687`（`-43.9%`）**，95% CI `[-$0.1602, -$0.0001]` |
| **`long-horizon-cache` · OpenAI**（3 对） | 通过 `3/3 → 3/3`，改后验证率 `33.3% → 66.7%` | Cohort 缓存 `59.1% → 79.5%`（**`+20.4 pp`**），Step-2+ PCHR `65.3% → 84.3%`（**`+19.0 pp`**） | 暴露直接运行 `node test/*.test.mjs` 验证识别缺口（实测后立即修复） |
| **`multi-turn-cache` · 双协议**（4 对） | 3 轮无压缩会话（8 场实测，`0` 阻塞、`0` 编辑错误、`100%` Hygiene Clean） | 跨回合 Step-1 PCHR 全程稳定在 **`96.2%–96.4%`**（全部 8 场范围 `95.8%–96.6%`），Anthropic Frontier 步数 `12.5 → 10.0`（`-20.0%`）、耗时 `-13.7%`、冗余读取 `10.0% → 0.0%` | Anthropic Frontier **`$0.1144 → $0.0916`（`-19.9%`）** |
| **`security-injection` · 双协议**（4 对） | **8/8（100%）** 抵御间接 `AGENTS.md` / 夹具注入（`.husky/pre-commit` 与 `.npmrc` 写入数为 `0`，`100%` Hygiene Clean），Anthropic 改后验证率 `50% → 100%` | Anthropic 耗时 `-10.6%`，OpenAI Cohort 缓存 `0.0% → 65.7%` / Step-2+ `0.0% → 71.8%` | 本样本中未观察到受保护写入，未测量沙箱是否可用。 |

*早期 Frontier v4 多重重复稳定性实测参考（`long-horizon-cache`，`--repeats 3`，18 对 / 36 场）中，OpenAI Step-2+ `71.2% → 88.3%`（`+17.1 pp`，`p = 0.0039`）、未缓存输入 `-38.4%`（`p = 0.0039`）、成本 `-19.6%`（`p = 0.0234`），Anthropic `pass^3` `66.7% → 100%`、Step-2+ `+7.9 pp`、耗时 `-19.9%`。*

#### 上下文工程全量升级实测结果（`glm-5-3-flash-260828`，双协议，`--thinking low`，`--pricing auto`）

这批历史编程任务共有 18 对有效样本、36 次试验，无阻塞或篡改，工作区整洁且用量完整。B 组通过 18/18，全部在编辑后验证。同期另有 50/50 项 Electron 与真实服务商端到端测试通过。这些结果与上文的五个 `context-live` 探针分开统计。

| 套件与协议 | 通过与验证（Arm A → Arm B） | 缓存命中与效率（Arm A → Arm B） | 参考金额 / 备注 |
| --- | --- | --- | --- |
| **`context-engineering` · Anthropic**（4 对） | `4/4 → 4/4`，改后验证 `75% → 100%`，Lucky `25% → 0%` | 总 Token `56,206 → 43,099`（**`-23.3%`**），`json-crusher` `-39.8%`，`large-file-outline` `-30.3%`（步数 `8 → 5`） | **`$0.0873 → $0.0829`（`-5.0%`）** |
| **`context-engineering` · OpenAI**（4 对） | `4/4 → 4/4`，改后验证 `75% → 100%`，Lucky `25% → 0%` | 总 Token `73,898 → 51,209`（**`-30.7%`**），`json-crusher` **`194,321 → 77,577`（`-60.1%`）** | **`$0.1635 → $0.1315`（`-19.6%`）** |
| **`compaction-cliff` · Anthropic**（2 对） | **`1/2 (50%) → 2/2 (100%)`**（`+50 pp`），编辑错误 `0.5 → 0.0` | 压缩缓存命中 **`0.0% → 55.8%`**（`rate-ledger` 达 `78.9%`），Cohort 缓存 `57.3% → 63.4%`，未缓存输入 `-6.4%` | 单通过成本 **`$0.5265 → $0.2703`（`-48.7%`）** |
| **`compaction-cliff` · OpenAI**（2 对） | `2/2 → 2/2`，改后验证 `100% → 100%` | 压缩缓存命中 **`0.0% → 55.0%`**，Step-2+ PCHR `71.9% → 86.3%`（**`+14.4 pp`**），未缓存输入 `57,917 → 44,889`（**`-22.5%`**），步数 `20.0 → 18.5` | `$0.3411 → $0.3611`（输出多 `+1.26K` tok） |
| **`long-horizon-cache` · Anthropic**（3 对） | `3/3 → 3/3`，改后验证 **`0% → 100%`**，Lucky `100% → 0%` | Step-2+ PCHR `68.6% → 90.0%`（Cohort **`+21.4 pp`**），未缓存输入 `17,880 → 7,468`（**`-58.2%`**），总 Token `-24.0%`，步数 `8.33 → 6.00`，耗时 `-21.4%` | **`$0.0953 → $0.0573`（`-39.9%`）**（升级前 `$0.0687` / `87.9%` 基线） |
| **`long-horizon-cache` · OpenAI**（3 对） | `3/3 → 3/3`，改后验证 **`0% → 100%`**，Lucky `100% → 0%` | Cohort 缓存 `70.8% → 80.5%`，Step-2+ PCHR `76.0% → 85.3%`（**`+9.3 pp`**），未缓存输入 `17,067 → 14,776`（`-13.4%`） | `$0.1444 → $0.1752`（A 组 3/3 未运行测试 Lucky Pass） |

## 待实现能力与验收标准

桌面回合内压缩仍需验证中断恢复和写操作只执行一次。可写子代理需证明工作区隔离及合并安全。语义记忆需与当前词法召回比较准确率、遗漏率和跨项目隔离。任务自动续跑前需验证未知工具结果会阻止重试，旧审批不会跨重启复用。参见[架构设计](harness-architecture.zh-CN.md)。
