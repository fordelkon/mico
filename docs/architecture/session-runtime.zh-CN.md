# Mico 如何执行一次编程会话

[English](session-runtime.md) · [架构总览](README.zh-CN.md) · [分层架构](layered-harness.zh-CN.md) · [交互图](../diagrams/mico-runtime-workflow.zh-CN.html) · [评测与验证](evaluation-and-verification.zh-CN.md) · [宿主接入指南](../../packages/coding-agent/README.zh-CN.md)

你让 Mico「查一下 CI 为什么失败，先别改文件」。它读日志时，你得知 Linux 已经修好。要让它接下来只查 Windows，选 **Steer**。要等调查结束后再让它补回归测试，选 **Queue**。如果已有一笔写入正在等你审批，还要单独点 **Deny** 拒绝。

这些操作由编程代理的 Harness 协调。它负责准备模型请求、执行工具、记录结果，并在中断后恢复工作。理解它的关键是分清**界面正在显示什么、宿主已经保存什么、模型下一步能看到什么**。命令还没结束，界面就可以显示输出；完整工具结果已存入持久化 SQLite 数据库，而模型收到的可能是压缩摘要与回读查询句柄。

快速跳转至[纠正与排队](#2-回复进行中如何改变方向) · [技能](#3-模型究竟能看到什么) · [工具与子代理](#4-为调查选择合适的工具) · [审批与 MCP](#5-授权与外部工具) · [输入预算](#6-输入越来越长时会发生什么) · [检查点](#7-检查点能保留什么) · [记忆与交接](#8-记忆任务进度与日志) · [中断恢复](#9-流式显示重试与恢复) · [运行详情](#10-如何检查一次运行)

## 1. 从一条消息到一次模型请求

一个会话包含多个用户回合。重试会让同一回合产生新的执行尝试。每次尝试可分成多个模型步骤，步骤之间可以执行工具。本文跟随桌面请求。[无头工厂 `createAgentSession`](../../packages/coding-agent/README.zh-CN.md)共用同一回合执行器，使用内存存储与可选的 JSONL 历史。桌面租约、恢复界面和按窗口审批由 Electron 宿主负责。

[![回复何时可见、提交或取消？](../diagrams/mico-runtime-workflow.zh-CN.svg)](../diagrams/mico-runtime-workflow.zh-CN.html)

*图中展示请求从准入、[授权](#5-授权与外部工具)、执行到结算的过程。[交互图](../diagrams/mico-runtime-workflow.zh-CN.html)提供各阶段的源码链接。*

1. [输入框](../../src/renderer/components/chat/composer/draft/composer-drafts.ts)还原长粘贴的正文。[传输层](../../src/renderer/services/ai-transport/electron-chat-transport.ts)先订阅事件，再通过[桌面客户端](../../src/renderer/api/desktop-client.ts)和[预加载接口](../../src/preload/desktop-api.ts)提交当前消息和选项，并按请求 ID 筛选回复。[主进程 IPC](../../src/main/ipc/register.ts)核实调用方并[校验请求](../../src/main/ipc/transport/define-channel.ts)，再交给 [SessionHost](../../src/main/ai/session/host/session-host.ts) 从持久化存储重建历史。详见[桌面宿主架构](desktop-host.zh-CN.md)。
2. [CodingAgent](../../packages/coding-agent/src/runtime/coding-agent.ts) 协调活动请求与摘要任务。[TurnExecutor](../../packages/coding-agent/src/runtime/turn/executor.ts) 管理回复生命周期，委托[回合准入](../../packages/coding-agent/src/runtime/turn/admission.ts)解析模型能力和思考等级、捕获工作区上下文并检查输入预算。同一会话同时只能有一条活动回复，其他会话可独立运行。
3. [SQLite 会话存储](../../src/main/ai/session/store/sqlite-session-store.ts)在范式化的 `sessions.db`（[`0001_mvcc_session_store`](../../src/main/data/sessions/migrations.ts)）中开启 MVCC 事务。[SessionRuns](../../src/main/ai/session/lifecycle/runs.ts) 在 `session_leases` 中获取带纪元防护的 `run` 租约（`run` / `compaction` / `delete` 租约纪元），为新回合固定最新检查点、记录执行配置，将消息正文存入去重的 [CAS Blob 存储](../../src/main/data/sessions/cas-blobs.ts)（`blobs`，>= 2 KiB 自动 gzip 压缩），并在同一事务中消费匹配的追问队首。准备期间切换的默认模型对后续新回合生效；重试沿用原配置和原检查点。[Models](../../src/main/ai/models/models.ts) 允许修正 API 密钥，但原模型或端点变更会阻止重试。详见[存储与持久性](storage-and-durability.zh-CN.md)。
4. [服务商工厂](../../packages/ai-providers/src/create-provider.ts)在适配器序列化前规整历史。[模型循环](../../packages/agent-core/src/loop/model-loop.ts)收集[助手响应流](../../packages/agent-core/src/loop/assistant-stream.ts)，将模型步骤写入 `model_steps`，再[派发可执行调用](../../packages/agent-core/src/loop/tool-batch.ts)。若模型同时请求读取 A 和 B 而 B 先完成，桌面端会立即记录并显示 B，下一步模型仍按 A、B 顺序接收结果；恢复时[工具重放](../../packages/coding-agent/src/session/tool-replay.ts)还原相同顺序。[标题生成](../../packages/coding-agent/src/runtime/session/title-generator.ts)使用独立请求，不影响正文回复。

## 2. 回复进行中如何改变方向

| 操作 | 何时生效，如何保存 |
| --- | --- |
| 继续输入 | 文字留在草稿里。切换会话后，原会话仍可继续运行。 |
| **Steer** 本轮纠正 | 把纯文本补充交给当前尝试。每次尝试最多 32 条，每条去首尾空白后最多 8,192 个 UTF-16 单元。窗口、会话、请求与客户端更新 ID 共同标识提交，确认同一内容时复用该 ID。 |
| **Queue** 排队跟进 · Ctrl+Enter 或 Cmd+Enter | 另存一条纯文本，稍后开启新回合。每个会话最多 10 条，每条最多 65,536 个 UTF-16 单元。支持编辑、排序、删除或暂停，投递时采用当时的会话选项。 |
| **Stop** 停止 | 取消待处理的审批，向在途工作发出停止信号。等结算确认后再发送；已发生的改动需回到工作区核实。 |

纠正从 `pending` 进入 `applied` 或 `expired`。Mico 等待当前模型步骤和整批工具（含审批）结束，按到达顺序放入下一次请求，在预算检查通过后、派发前记录已应用。即使模型刚给出纯文本结论，收到纠正后也可继续一步。**已应用仅表示进入准备好的请求。** 服务商仍可能投递失败，模型也可能未照做。未用上的纠正随本次尝试过期。

排队消息在准入前不进入模型历史。运行中的会话在上一条回复成功后投递队首；编辑期间暂缓，取消、失败或重开后暂停直至 **Resume queue**。准入事务会原子复核队首 ID 与正文并移除该项，准入失败则保留在队列中。两条队列的状态机均由 [`SteeringQueue.tla`](../../packages/coding-agent/models/SteeringQueue.tla) 与 [`FollowUpQueue.tla`](../../packages/coding-agent/models/FollowUpQueue.tla) 形式化验证。

[纠正日志](../../src/main/ai/session/journal/steering.ts) · [队列存储](../../src/main/ai/session/journal/follow-ups.ts) · [队列投递](../../src/renderer/hooks/chat/follow-up-queue.ts)

## 3. 模型究竟能看到什么

[回合上下文构建器](../../packages/coding-agent/src/runtime/turn/capture.ts)按缓存友好的环形层级组装请求，使输入未变时服务商可复用字节稳定的前缀。详见[上下文预算图](../diagrams/mico-context-assembly.zh-CN.html)与[上下文与记忆](context-and-memory.zh-CN.md)。

| 位置 | 具体内容 |
| --- | --- |
| **Ring-1 静态前缀**（历史之前） | 由 [`buildSystemPrompt`](../../packages/coding-agent/src/context/prompt/system-prompt.ts) 生成的系统规则（`PromptPreset`：`minimal`、`frontier` 或桌面默认 `standard`），紧随带来源归属的根目录项目指导（依次查找 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md`，上限 64 KiB，超过 32 KiB 触发 Map-not-Manual 膨胀诊断）、L0 `mcpServerMap`（<= 1.5 KiB）、项目参考资料以及可选的 L0 公平注水 `SkillCatalog` 领域地图（<= 4 KiB 完整/项目行，或 <= 1 KiB 领域聚类回退）。工具定义随请求发送，每次调用由运行时校验权限。 |
| **隔离约束块** | 持久化在 MVCC 存储中的 `<session-constraints>`，置于有损检查点之外，使权威用户约束在压缩后依然生效，同时忽略用户文本或工具输出中伪造的同名标签。 |
| **截至本轮请求** | 已固定的检查点（如果有）、未覆盖历史、本轮用户消息及显式调用的技能指令。[重放模块](../../src/main/ai/session/journal/replay.ts)以 `turnContextEnd` 标记该边界。 |
| **本轮边界处** | 回合级动态附加项：临时性的 MCP 不可用提示（故意移出 Ring-1 以防故障击穿提示词缓存）、Hybrid BM25 技能建议、符合条件的任务交接以及作用域记忆索引。它们位于本次尝试的工具交互与纠正之前。 |
| **继续执行时** | `Read`、`Edit` 或 `Write` 成功后，惰性锁存子目录 `AGENTS.md`（单文件 <= 16 KiB）以及前端文件（`.tsx`/`.jsx`/`.css`/`.scss`/`.sass`/`.less`/`.vue`/`.svelte`）对应的 `DESIGN.md` 设计令牌摘要（<= 4 KiB），并插入安全槽位避免拆散工具调用/结果配对。瞬态运行时计量与预算提醒追加在尾部，不写入持久化历史。 |

第一步将记忆计入基础估算，再依次用剩余空间容纳静态技能目录、任务交接与本轮技能建议，并在本次尝试中保持该选择。首次编辑前必须遵守的规则应写在[根目录项目指导](../../packages/coding-agent/src/workspace/project-guidance.ts)：编辑之后才发现的子目录指导无法追溯约束已完成操作。

### 查找并调用技能

Mico 将目录中的技能描述上限设为 1,024 个 UTF-16 单元，同时保留完整 `SKILL.md` 供查阅；为兼容跨客户端技能文档，接受字符串或字符串列表形式的 `allowed-tools`（实际工具权限与审批仍严格遵循 Mico 的设置与钩子）。完整契约见[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)。

1. [技能快照](../../packages/coding-agent/src/knowledge/skills/snapshot.ts)处理重名并对选中的技能分级。项目技能优先于同名用户技能。被拒绝的技能不能自动调用。
2. 精简的[技能目录](../../packages/coding-agent/src/knowledge/skills/catalog-builder.ts)帮助模型发现技能。未显式调用技能时，可在输入预算内附加相关建议。建议不会授予权限。
3. [`SearchSkills`](../../packages/coding-agent/src/tools/knowledge/skill-tools.ts) 对匹配项排序，`LoadSkill` 读取指令，`ReadSkillResource` 读取技能目录中的相对路径资源。这些操作只读取内容，不运行脚本。
4. **显式 `$` 调用。** 使用 **$** 选择允许用户调用的技能会直接附带其指令，并仅为该精确 ID 授予本次请求的手动访问权限。重试复用已接受指令，开启新回合才会读取更新。

### 保存可复用流程

若希望在修复非直观问题（如 Windows 路径分隔符不一致）后收到沉淀建议，请开启 **Settings → Skills → Suggest reusable skills**（默认关闭）并保持 **Workspace · .agents** 启用。

在桌面端完整工作区配置下，`Edit` 或 `Write` 成功后紧跟一次可识别的通过态 `Bash` 检查（如 `pnpm test`，排除 `pnpm test || true` 这类掩盖退出码的命令）会触发一次提醒；保存前再次修改文件会关闭该窗口。批准 [`SaveSkill`](../../packages/coding-agent/src/tools/knowledge/save-skill.ts) 前请核对提案（即使开启 `accept-edits` 也必须审批）。弹窗前，`SaveSkill` 执行 **4 道校验闸门**：

1. 知识安全扫描（`unsafeKnowledgeReason`）与受保护规范路径验证。
2. 静态信任分级（`gradeSkillTrust`）——拦截 `REJECT`。
3. 静态技能 Lint（`lintSkillDocument`）——拦截 `error` 级违规。
4. 与现有项目技能的正向 TF-IDF 冲突检测（阈值 `0.45`）。

批准后以独占方式（`wx`、`0o600`）创建 `.agents/skills/learned-<name>/SKILL.md`（带 `disable-model-invocation: true`），绝不覆盖已有文件；后续回合手动选择 `$learned-<name>` 调用。

## 4. 为调查选择合适的工具

| 已知条件 | 代理可以怎么做 |
| --- | --- |
| 已知文件或搜索条件 | [`Read`](../../packages/coding-agent/src/tools/filesystem/read-tool.ts) 的 `offset` 从 1 开始。未指定范围读取较大的[受支持文件](../../packages/coding-agent/src/workspace/outline/types.ts)时，可能返回文件头与符号范围。指定 `offset` 和 `limit` 读取所需行。读取生成的锁文件时将上限设为 200 行以内，或用 `Grep` 搜索。 |
| 需要运行检查或查看命令输出 | [`Bash`](../../packages/coding-agent/src/tools/shell/bash-tool.ts) 流式返回前台命令输出。截断结果可附带 `ReadToolResult` 句柄，指向最多 512 KiB 的较大采集内容。超出采集上限的字节无法通过句柄恢复。 |
| 下一步路径依赖上一步结果 | [`RunCode`](../../packages/coding-agent/src/tools/code-mode/run-code-tool.ts) 在独立的 QuickJS-WASM 工作线程中执行短程序。每次嵌套调用仍经过工具注册表。 |
| 多个问题可以独立调查 | [`SpawnAgent`](../../packages/coding-agent/src/agents/orchestration/tools.ts) 把任务分派给一个或多个子代理。在 [Agents 标签页](../../src/renderer/components/chat/workspace-dock/agents-tab.tsx)跟踪它们。 |
| 文件变动或输出截断后需回看原文 | [`ReadToolResult`](../../packages/coding-agent/src/tools/context/read-tool-result.ts) 在持久化 CAS 索引中检索或切片，无需重复执行原工具。核实文件现状请用 `Read`。 |
| 用户已授权修复 | [`Edit`](../../packages/coding-agent/src/tools/filesystem/edit-tool.ts) 先精确匹配再保守模糊匹配，保留 UTF-8 BOM 与换行符；[`Write`](../../packages/coding-agent/src/tools/filesystem/write-tool.ts) 创建或替换文件。同路径改动经 [`FileMutationQueue`](../../packages/coding-agent/src/tools/operations/file-mutation-queue.ts) 串行化。语法检查不能证明行为正确，应核对 diff 并通过 `Bash` 运行测试。 |

### 依赖上一步结果的读取

假设 `ci/latest.txt` 只包含一条日志相对路径。以下是 `RunCode` 请求的 `code` 字段。它限定读取范围，最多返回五条匹配行。

```js
const index = await tools.read({ file_path: 'ci/latest.txt', offset: 1, limit: 1 })
const log = await tools.read({ file_path: index.content.trim(), offset: 1, limit: 200 })
return log.content.split('\n').filter(line => line.includes('AssertionError')).slice(0, 5)
```

在完整工作区中，[工具配置](../../packages/coding-agent/src/runtime/tools/workspace-tools.ts)决定外层可见工具。`hybrid` 同时展示常规工具和 `RunCode`，`code-only` 展示 `RunCode` 和可用的 `ReadToolResult`、`FoldContext`，`off` 关闭 `RunCode`。[嵌套执行器](../../packages/coding-agent/src/tools/code-mode/nested-runner.ts)逐次检查实际调用。需要审批时，[重放逻辑](../../packages/code-mode/src/replay/runner.ts)会为匹配的先前调用复用已有结果。可通过[执行轨迹](../../src/renderer/components/chat/conversation/tools/code-mode-trace.tsx)查看内部调用、输出和暂停。

### 委派独立调查

排查 CI 时，可以让 explorer 定位失败断言，同时让 verifier 核对证据。[角色配置](../../packages/protocol/src/subagents/profiles.ts)定义工具与预算。[协调器](../../packages/coding-agent/src/agents/orchestration/coordinator.ts)限制委派深度与共用并发数。桌面策略默认最多两层、八个活跃子代理。子代理只能收窄继承的权限。分叉可以复用已结算的父级前缀，模型路由不同、前缀不可用或缓存已冷却时改用隔离上下文。

- **共享线索。** 父代理可以让 verifier 在并行调查时接收 explorer 的发现。需要独立核对时，可让 verifier 保持隔离。[协作规则](tools-skills-mcp.zh-CN.md#子代理编排)决定谁能接收证据以及何时将其交给模型。
- **调整方向。** 如果 Linux 问题已修复，可请父代理安排相关子代理专查 Windows。向子代理发送纠正意见不会解答它提出的问题。待审批的操作仍需单独允许或拒绝。
- **解决阻塞。** 子代理提出问题后，可以继续独立检查。必须等待决定才能继续时，它会保存工具交互，进入 `waiting_parent`。父代理或用户可回答对应的问题。如果子代理收尾时仍未获得决定，请查看它的 `needs_decision` 报告，带上答复恢复任务。
- **收集结果。** 父代理在剩余的回合预算内等待关联的子代理。明确要求提前返回时可用 `detached: true`。报告不会重启已经结束的父回合。取消回合也会停止正在等待答复的子代理。
- **停止工作。** `StopAgent` 默认采用 `abort`。指定 `wrap_up` 可请求最后一次禁用工具的收尾。[预算检查](../../packages/coding-agent/src/agents/orchestration/policies/budget-guard.ts)默认在用量达到 80% 时提醒一次，触限时可发起收尾。`partial_budget` 报告可能仍有未完成的检查。

打开 **Agents** 并选择子代理，即可[查看交接记录](../../src/renderer/components/chat/workspace-dock/agents-conversation.tsx)。**Queued** 表示消息正在等待纳入请求。**Included in model input** 表示运行时准备的模型请求中包含这条消息。子代理实际执行了什么仍需通过答复或测试核实。**Inclusion unconfirmed** 表示视图中没有本次分派对应的回执。

[桌面策略](../../src/main/ai/session/host/agent-policy.ts)可以提供直接编辑共享工作区的 coder。隔离工作树中处于 `waiting_merge` 的补丁仍需审查。应用或丢弃前请审阅[工作树差异](../../src/renderer/components/chat/workspace-dock/agents-worktree-diff.tsx)。在共享工作区执行的测试只能覆盖该目录中已有的改动。

[工作区工具](../../packages/coding-agent/src/runtime/tools/workspace-tools.ts) · [工具、技能与 MCP](tools-skills-mcp.zh-CN.md)

## 5. 授权与外部工具

桌面宿主在派发前记录工具意图。[批量调度器](../../packages/coding-agent/src/tools/registry/batch.ts)保存输入快照，并在 [beforeToolCall 钩子](../../packages/coding-agent/src/tools/registry/interceptors.ts)改写参数时重判并发资格；钩子异常或超时均失败关闭。[注册表](../../packages/coding-agent/src/tools/registry/registry.ts)将参数校验和权限检查交给 [`ToolCallPreparer`](../../packages/coding-agent/src/tools/registry/preparation.ts)。[执行回调](../../packages/coding-agent/src/tools/registry/settlement.ts)在副作用发生前记录启动事件，结果确定后记录结算事件。[ToolApprovals](../../src/main/ai/session/governance/approvals.ts) 仅接受发起窗口的决定（由 [`ApprovalSenderLifecycle.tla`](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla) 验证）；[渲染端队列](../../src/renderer/hooks/chat/pending-approvals.ts)独立于会话流跟踪待审批卡片。

[输入框](../../src/renderer/components/chat/composer/composer-permission-selector.tsx)分别设置 **Access**（Workspace、Read-only、Full）与 **Approval**（Request、Auto、Turbo、Plan）。[默认值](../../packages/protocol/src/config/agent-defaults.ts)为 `workspace-write` 和 `ask`。判断实际隔离情况时请核对沙箱后端与网络策略。定时只读回合使用协议中的额外模式 `dont-ask`，需要提示审批的调用会被拒绝。

| 操作 | 执行前应核查的内容 |
| --- | --- |
| 本地文件 | [路径策略](../../packages/coding-agent/src/governance/path-policy.ts)检查请求路径与规范路径。非只读模式下，`auto` 和 `turbo` 可以放行普通写入。[受保护路径](../../packages/coding-agent/src/governance/authorization/permission-policy.ts)适用更严格的规则。分类器不能放行硬锁定目标和敏感凭据的写入。 |
| 命令 | 安全读取与验证命令可能自动运行。普通 Shell 命令需要 Turbo 模式、工作区写权限和[内核隔离条件](../../packages/coding-agent/src/governance/sandbox-posture.ts)才符合自动放行策略。Plan 允许自动运行只读命令。危险命令可能被直接拦截。 |
| 持久修改 | `RememberMemory`、`ForgetMemory` 与 `SaveSkill` 需要授权。测试通过、已存偏好与本轮纠正都不授予写入权限。 |
| 拒绝 | [权限层](../../packages/coding-agent/src/governance/authorization/evaluator.ts)在同一尝试内抑制相同工具和参数的重复弹窗（含嵌套读取）。请求变更后按[策略](../../packages/coding-agent/src/governance/authorization/permission-policy.ts)重新评估。 |
| [Lethal Trifecta 安全护栏](../../packages/coding-agent/src/governance/information-flow/taint-policy.ts) | 私有数据与不可信输入的标记同时生效时，开放世界 MCP 调用（含只读）需确认。出站 Bash 检查会考虑网络隔离情况。不可信输入还会阻止保存 `hard_guardrail` 或 `pinned` 记忆。 |

[授权检查](../../packages/coding-agent/src/governance/authorization/evaluator.ts)在调用[可选分类器](../../packages/coding-agent/src/governance/authorization/classifier/gate.ts)之前检查策略、[会话规则](../../packages/coding-agent/src/governance/authorization/grants/session-rules.ts)和适用的[授权记录](../../src/main/ai/session/governance/approval-grants/store.ts)。钩子强制要求审批时不会自动放行。审批前请核实实际参数、来源与作用范围。修改参数后运行时会再次检查。

### MCP

Mico 在项目会话中开放已选的 MCP 工具。启用前先审核服务器。默认策略会在外部调用前请求审批。会话规则可以授权特定服务器上的特定工具。仅发现或本地检索工具不会授予权限。

[MCP 调用交互图](../diagrams/mico-mcp.zh-CN.html) · [工具、技能与 MCP](tools-skills-mcp.zh-CN.md) · [接入编程代理](../../packages/coding-agent/README.zh-CN.md#接入-mcp-工具)

#### 设置与发现

1. 打开 **Settings → MCP servers → Add server**。使用 HTTPS、本机回环 HTTP，或为 stdio 选择可信的本地可执行文件。本地服务器运行在工作区工具沙箱之外。
2. 使用 **Import JSON → Preview servers** 时，[导入器](../../src/renderer/components/settings/mcp/mcp-import-parser.ts)接受 `mcpServers`、`servers` 或单台服务器定义。草稿默认禁用，未选择任何工具。检查被丢弃的字段和隔离的凭据名称。通过 **Secrets** 为 HTTP 请求头或进程环境变量绑定凭据。不要在 URL、参数或明文设置中放入令牌。
3. 发现目录、检查工具、勾选所需项并保存。[`SearchMcpTools`](../../packages/coding-agent/src/tools/mcp/catalog.ts) 可返回摘要、完整 schema 或 `format: 'ts_stub'`。使用 `nextOffset` 翻页，通过 `serverId`、`exactTool` 与 `includeSchema: true` 请求完整 schema。

#### 调用前后

[`CallMcpTool`](../../packages/coding-agent/src/tools/mcp/mcp-tools.ts) 在审批前检查已保存的版本和参数。[宿主](../../src/main/ai/mcp/revalidation.ts)在派发前再次检查。仅当工具明确标为非破坏性，且连接已验证、仍在有效期内、目录没有变化时，才可以跳过刷新。破坏性工具、冷连接、已标脏或已过期的连接必须实时核验。[连接池](../../src/main/ai/mcp/pool.ts)在派发前最多重连一次，派发后不自动重试。

返回文本视为不可信内容。Mico 在字段提取和截断之前对可识别的密钥脱敏。如果结果溢写到存储，代理可以用返回的句柄调用 `ReadToolResult`。详见[目录与调用前重验](tools-skills-mcp.zh-CN.md#mcp-目录与调用前重验)和[重验模型](../../src/main/ai/mcp/models/McpCallRevalidation.tla)。

| 范围 | 当前限制 |
| --- | --- |
| [保存配置](../../src/shared/ipc/schemas/mcp.ts) | **64** 台服务器、跨服务器共 **2,048** 个已选工具、**16 MiB** `mcp-servers.json`（+ `catalog.db` FTS5 镜像）。 |
| 单台服务器发现上限 | **512** 个上报工具（含被排除项）、**64** 页、**2 MiB** 目录。 |
| [超时与缓存](../../src/shared/ipc/schemas/agent-settings.ts) | 超时 5–120 秒，默认 30 秒。目录复用窗口 0–300 秒，默认 60 秒。 |
| [输入校验](../../src/main/ai/mcp/tool-input.ts) | 最多 16 KiB、展开后 256 个节点、深度 10。支持有界的本地引用与可空联合类型。拒绝循环、远程引用和正则表达式。 |
| [模型可见工具](../../packages/coding-agent/src/tools/mcp/mcp-tools.ts) | 16 KiB 调用参数；最多 32 条 `extract` 路径；32 KiB 搜索/结果封包；12 KiB 内联 Presenter 上限。 |

## 6. 输入越来越长时会发生什么

[上下文估算器](../../packages/coding-agent/src/context/budget/estimator.ts)估算消息与工具声明。服务商报告输入用量后，Mico 可据此校准会话估算。用 `/context` 查看最近一次测量。

**回合开始前**，Mico 在[模型窗口](../../packages/protocol/src/context/budget.ts)中预留输出空间。未知窗口时桌面默认输入额度为 48,000 个估算 token。[准入阶段](../../packages/coding-agent/src/runtime/compaction/automatic.ts)可在记录新用户回合前对已完成前缀生成摘要并重新估算。

**回合执行期间**，[请求投影](../../packages/coding-agent/src/context/pipeline/prepare-turn-input.ts)缩短历史副本。[上下文管线](../../packages/coding-agent/src/context/pipeline/)限制单条观察结果的大小，精简重复或过时的读取，并可将已结算的写入参数替换为引用。[`FoldContext`](../../packages/coding-agent/src/tools/context/fold-context-tool.ts) 可摘要一段已完成的调查。日志保留原始执行事实。

**步骤之间**，若已启用回合内压缩，历史含工具结果、没有未决结果且请求估算超出预算，[回合内压缩控制器](../../packages/coding-agent/src/runtime/compaction/mid-turn.ts)最多尝试一次回合内压缩，保留尾部纠正。必要输入仍无法放入预算时停止派发。先检查已完成操作，再压缩或缩小下一次请求范围。详见[上下文与记忆](context-and-memory.zh-CN.md#观察生命周期确定性压缩与上下文折叠)。

### 回读当时的原始结果

缩短预览、`Bash` 512 KiB 溢写前采集、`CallMcpTool` 溢写输出、归档编辑参数与折叠片段均携带 24 位十六进制 CAS 句柄（`ReadToolResult handle=…`）。桌面端的 [`TurnObservations`](../../packages/coding-agent/src/context/observations/projection-state.ts) 由**持久化 SQLite CAS + FTS5 存储**（`sessions.db` 中的 `blobs`、`artifact_handles`、`artifact_chunks`、`artifact_chunks_fts`）支撑，重启后依然有效，覆盖 `Read`、`Glob`、`Grep`、`Bash`、`RunCode`、已归档编辑与溢写的 `CallMcpTool` 输出。

[`ReadToolResult`](../../packages/coding-agent/src/tools/context/read-tool-result.ts) 永不重跑原工具，支持 **4 种检索模式**：

| 模式 | 参数 | 行为与上限 |
| --- | --- | --- |
| **FTS5 全文检索** | `query`（可选 `handle`、`limit`） | 跨会话（或限定单句柄）BM25 全文检索，最多返回 20 条带 1-based 行号范围的命中。 |
| **正则过滤** | `handle`、`regex`（可选 `limit`） | 在单个观察内按行匹配正则：最多 50 条命中（每行 512 字符，总输出上限 16 KiB）。 |
| **按行切片** | `handle`、`lineStart`、`lineEnd`（可选 `limit`） | 1-based 行号切片（单次最多 400 行，受 `limit` UTF-16 字符数约束）。 |
| **UTF-16 分页** | `handle`、`offset`、`limit`、可选字面 `find` | 字面子串定位（`find`）与连续 UTF-16 分页（`limit` 2–4,096，默认 4,096），沿 `nextOffset` 续读。 |

```json
{ "handle": "0123456789abcdef01234567", "query": "AssertionError", "limit": 5 }
```

压缩后，最多 16 个被引用的句柄会在 `artifact_handles`（`pinned_checkpoint_id`）中固定并记录在 `<eviction-landmarks>` 中。

## 7. 检查点能保留什么

会话空闲时使用 `/compact`。桌面与[无头会话](../../packages/coding-agent/src/runtime/agent-session.ts)共用[压缩器](../../packages/coding-agent/src/runtime/compaction/compactor.ts)与[摘要生成器](../../packages/coding-agent/src/context/compaction/summarizer.ts)。

[![切换分支会恢复文件吗？](../diagrams/mico-history.zh-CN.svg)](../diagrams/mico-history.zh-CN.html)

*无头会话使用会话树。桌面端根据 SQLite 历史记录检查点。两者均确保切点两侧的工具调用和结果成对。*

1. [切点逻辑](../../packages/coding-agent/src/context/compaction/cut-point.ts)选择安全前缀。自动压缩达到软阈值后，如果后续步骤节省的用量不足以抵消重建缓存的成本，[成本检查](../../packages/coding-agent/src/context/compaction/economics.ts)可以推迟摘要。模型窗口硬上限优先。
2. 摘要生成器为约束、文件活动与重要观察结果的句柄保留空间。它可复用兼容的热缓存提示词，或发送去除推理的[有序批次](../../packages/coding-agent/src/context/compaction/summary-input-plan.ts)。
3. 校验阶段检查遗漏的约束与误报成功的陈述。Windows 测试失败的信息在摘要后仍需可见。接受和失败规则详见[压缩与知识分级](context-and-memory.zh-CN.md#压缩与知识分级治理)。
4. **原子提交。** 桌面端复核覆盖范围、源摘要值与执行配置后，经[检查点日志](../../src/main/ai/session/journal/checkpoints.ts)写入检查点。失败或取消保持原检查点不变；重放清除可能拉回已覆盖历史的续接 ID，同时保留合法签名推理。

## 8. 记忆、任务进度与日志

在 CI 案例中，「Windows 路径断言失败」属于本会话任务交接；「本项目构建 Windows 固定用该命令」属于经审批的项目记忆；命令原始输出属于会话日志与 CAS Blob 存储。详见[上下文与记忆](context-and-memory.zh-CN.md)与[存储与持久性](storage-and-durability.zh-CN.md)。

| 记录 | 适用范围与更新规则 |
| --- | --- |
| 工具日志与 CAS | [执行事实](../../src/main/ai/session/journal/tool-journal.ts)归属对应尝试；缩短模型视图绝不篡改持久化记录或 Blob。 |
| **PlanFence v3** 任务交接 | [`RecordTaskProgress`](../../packages/coding-agent/src/tools/tasks/task-progress-tool.ts) 记录目标、进度、下一步与阻塞项，并按可用情况保留文件或符号指纹、Git HEAD 与记忆版本。`ReadTaskProgress` 读取交接信息。 |
| 双时态 MVCC 记忆 | 存于工作区外 SQLite [`memory.db`](../../src/main/data/memory/migrations.ts)（`0001_memory_mvcc_bitemporal`）：每个作用域（`user` 或 `project`）上限 **10,000 条活动记录**与 1,000 个墓碑标记，单条正文 <= 4 KiB。每次写入分配单调 `commit_seq` 并追加不可变 `memory_versions` 行（支持 `getVersionHistory`、`asOf`、非破坏性 `rollback`），由 [`MemoryStoreMvcc.tla`](../../src/main/ai/memory/models/MemoryStoreMvcc.tla) 验证。 |
| 检查点 | 单个会话已完成前缀的有损摘要，不保存偏好也不授予命令权限。 |

存在有效计划时，[操作前检查](../../packages/coding-agent/src/runtime/guards/plan-fence-gate.ts)会在 Edit 或 Write 前核实相关依赖。命中保护范围、调用 ApplyEditPlan、运行不属于已识别验证的非只读 Bash 命令，或调用没有只读标记的 MCP 工具时，会检查全部依赖。与自身编辑记录哈希一致的改动会被忽略。首次发现漂移会拦截修改，需重新读取输入并通过 `RecordTaskProgress` 更新计划。更新后再次漂移会要求确认。

### 保存的知识如何进入请求

* **预览与快照隔离。** **Settings → Memory** 支持预览召回并配置自动召回、项目纳入与主题上限（0–3）。`openContext()` 固定 `snapshotCommitSeq` 提供回合快照隔离与读己之写，`checkRevisions()` 则查询实时头版本支撑 PlanFence v3。
* [检索](../../packages/coding-agent/src/knowledge/memory/recall/index.ts)按任务为记忆排序并生成大小受限的索引。[证据检查](../../packages/coding-agent/src/knowledge/memory/evidence/verify.ts)可以标记符号重命名及证据变更或缺失。执行前应对照工作区核实过期指导。
* 记忆写入需要授权与[治理与安全检查](../../packages/coding-agent/src/knowledge/memory/governance.ts)。在 **Settings → Memory** 中可以查看来源或忘记记录。详见[记忆来源与复核](context-and-memory.zh-CN.md#记忆来源与复核)。

[记忆契约](../../packages/protocol/src/knowledge/memory.ts) · [校验规则](../../packages/protocol/src/knowledge/memory.schema.ts) · [尝试记忆引用](../../packages/coding-agent/src/runtime/step/memory-reference.ts) · [记忆存储](../../src/main/ai/memory/memories.ts)

## 9. 流式显示、重试与恢复

[显示组装器](../../packages/coding-agent/src/session/presentation/display.ts)会在工具调用与生效纠正前后拆分正文，即便服务商复用同一流 ID。渲染端按最多 16 ms 或 4,096 UTF-16 单元合批文本，并以 50 ms 节流订阅[会话记录](../../src/renderer/hooks/chat/conversation-transcript.ts)；[活动状态](../../src/renderer/hooks/chat/use-chat-activity.ts)独立跟踪在途回复与压缩任务。

| 遇到的情况 | Mico 如何处理 |
| --- | --- |
| 首个流分片前的临时服务商故障 | 在共享额度内[重试已准备步骤](../../packages/agent-core/src/retry/model-step-retry.ts)（默认每次尝试 4 次，保留已结算工具，由 [`ModelStepRetry.tla`](../../packages/agent-core/models/ModelStepRetry.tla) 验证）。流内 `overloaded_error` 归为可重试 `rate_limit`；HTTP 429 配额/计费耗尽为不可重试 `quota`；`maxRetryAfterMs` 拒绝过长等待。流开始后失败不自动重试。 |
| 服务商报告输出长度上限 | 无工具调用时允许续写一次，再次触限则失败。截断的工具调用不执行，直接以错误结算供模型精简重试。 |
| 回合达到 `maxSteps` 或 `maxDurationMs` | [模型循环](../../packages/agent-core/src/loop/model-loop.ts)统一执行 `maxSteps` 与活动时长 `maxDurationMs` 上限，超限时抛出 `StepLimitError`（`limit: 'steps'` 或 `'time'`，映射为 `step_limit`）。[子代理循环](../../packages/coding-agent/src/agents/orchestration/execution/runner.ts)在触达步数/预算上限、格式修复或收到 `StopAgent` `wrap_up` 时，通过 `onAfterStep` 返回 `{ action: 'wrap_up', continuationPrompt, allowStepOverrun: true }` 申请一次禁用工具的宽限收尾步骤；循环以 `stopReason: 'wrapped_up'` 结束该步骤，模型擅自发起的工具调用会触发 `ToolLoopError`。 |
| 重复或交替工具失败 | [循环守卫](../../packages/agent-core/src/guards/repeated-tool-failures.ts)（由 [`RepeatedToolFailures.tla`](../../packages/agent-core/models/RepeatedToolFailures.tla) 验证）跟踪连续相同失败批次及 20 条失败滑动窗口：3 次警告、5 次禁用工具（仍保留工具声明维持缓存）并在 `maxSteps` 额度内进入单步无工具收尾（`stopReason: 'wrapped_up'`），成功后清理对应目标失败计数，撤回后继续调用工具会触发 `ToolLoopError`。 |
| 连续三轮单操作修改同一路径 | 工具与预算允许时，提醒模型检查 diff 并验证行为。 |
| 准备卡住或用户取消 | 释放只读等待并等待已启动工具结算；未知结果在核实对账前阻止不安全重试。 |
| 应用重启或工具执行中崩溃 | [启动流程](../../src/main/main.ts)在注册 IPC 前标记中断运行。范式化 [`tool_ledger`](../../src/main/data/sessions/migrations.ts) 维护 **7 种状态**：`accepted`、`started`、`settled`、`unknown_pending_reconcile`、`reconciled_completed`、`reconciled_failed`、`reconciled_not_executed`。未启动的 `accepted` 调用在[重放](../../src/main/ai/session/journal/replay.ts)时合成错误；中断的 `started` 调用转入 **`unknown_pending_reconcile`**，阻塞重试与压缩（[`runs.ts`](../../src/main/ai/session/lifecycle/runs.ts)，由 [`DurableJournal.tla`](../../packages/coding-agent/models/DurableJournal.tla) 验证），直至显式调用 [`reconcileToolExecution`](../../src/main/ai/session/store/sqlite-session-store.ts) 记录该工具属于 `completed`、`failed` 还是 `not_executed`。追问队列需手动恢复。 |

## 10. 如何检查一次运行

打开 **Runs** 查看状态、模型步骤、工具结果、纠正与用量。[诊断查询](../../src/main/ai/session/observability/diagnostics.ts)聚合规范化记录并单列辅助模型用量。缺失用量视为未知。对于中断的工具，请先[检查调用参数](../../src/main/ai/session/journal/tool-recovery.ts)和工作区实际状态，再确认结果。确认只记录决定，不会重新执行工具。

要了解某项上下文为何被纳入或省略，打开[上下文投影检查器](../../src/renderer/components/chat/conversation/context-projection-inspector.tsx)。[投影记录器](../../packages/coding-agent/src/runtime/step/projection-snapshot.ts)按步骤记录项目指导、技能、MCP、交接与记忆的选择依据。排查时应区分预算不足和目录为空。

运行 `/context` 可在会话内即时检查最近一次准入请求的估算详情（回复进行中亦可用）；该本地命令不创建回合也不请求模型。[上下文测量事件](../../packages/protocol/src/context/measurement.ts)报告校准后的输入估算、上限、`shortenedToolResults`、`archivedToolInputs`、`cacheHitRate`、根目录 `guidanceDiagnostics`（`AGENTS.md` > 32 KiB 膨胀告警）以及 **8 桶**可加总 Token 瀑布分布：

1. `systemAndTools`（含各工具声明 token 统计）
2. `workspaceGuidance`
3. `skillsAndMcpCatalog`
4. `recalledMemory`
5. `compactionCheckpoint`
6. `conversationText`
7. `toolObservations`
8. `reasoning`

仅凭运行完成不能证明诊断正确：应逐一核对失败断言、审批记录、纠正位置与任务交接状态。详见[评测与验证](evaluation-and-verification.zh-CN.md)及[架构契约](../design.zh-CN.md#主进程-ai-模块)。
