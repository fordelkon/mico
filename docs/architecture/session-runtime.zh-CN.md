# Mico 如何执行一次编程会话

[English](session-runtime.md) · [架构总览](README.zh-CN.md) · [分层架构](layered-harness.zh-CN.md) · [交互式架构浏览器](../diagrams/harness-explorer.html) · [评测与验证](evaluation-and-verification.zh-CN.md) · [宿主接入指南](../../packages/coding-agent/README.zh-CN.md)

你让 Mico「查一下 CI 为什么失败，先别改文件」。它读日志时，你得知 Linux 已经修好。要让它接下来只查 Windows，选 **Steer**。要等调查结束后再让它补回归测试，选 **Queue**。如果已有一笔写入正在等你审批，还要单独点 **Deny** 拒绝。

这些操作由编程代理的 Harness 协调。它负责准备模型请求、执行工具、记录结果，并在中断后恢复工作。理解它的关键是分清**界面正在显示什么、宿主已经保存什么、模型下一步能看到什么**。命令还没结束，界面就可以显示输出；完整工具结果已存入持久化 SQLite 数据库，而模型收到的可能是压缩摘要与回读查询句柄。

快速跳转至[纠正与排队](#2-回复进行中如何改变方向) · [技能](#3-模型究竟能看到什么) · [工具与子代理](#4-为调查选择合适的工具) · [审批与 MCP](#5-授权与外部工具) · [输入预算](#6-输入越来越长时会发生什么) · [检查点](#7-检查点能保留什么) · [记忆与交接](#8-记忆任务进度与日志) · [中断恢复](#9-流式显示重试与恢复) · [运行详情](#10-如何检查一次运行)

## 1. 从一条消息到一次模型请求

一个会话包含多个用户回合。重试会让同一回合产生多次执行尝试。每次尝试又可以分成多个模型步骤，步骤之间可以执行工具。

![Turn 生命周期、失败关闭安全闸门与工具批处理](../diagrams/harness/02-execution-workflow.zh-CN.svg)

*图中展示请求从准入、[授权](#5-授权与外部工具)、执行到结算的过程。[交互式架构浏览器](../diagrams/harness-explorer.html)提供各阶段的源码链接。*

1. [输入框](../../src/renderer/components/chat/composer/draft/composer-drafts.ts)还原长粘贴的正文。[传输层](../../src/renderer/services/ai-transport/electron-chat-transport.ts)先订阅事件，再通过[预加载接口](../../src/preload/desktop-api.ts)提交当前消息和选项，并按请求 ID 筛选回复。[主进程 IPC](../../src/main/ipc/register.ts)核实调用方并[校验请求](../../src/main/ipc/define-channel.ts)，再交给 [SessionHost](../../src/main/ai/session/session-host.ts) 从持久化存储重建历史。详见[桌面宿主架构](desktop-host.zh-CN.md)。
2. [CodingAgent](../../packages/coding-agent/src/runtime/coding-agent.ts) 协调活动请求与摘要任务。[TurnExecutor](../../packages/coding-agent/src/runtime/turn/executor.ts) 管理回复生命周期，委托[回合准入](../../packages/coding-agent/src/runtime/turn/admission.ts)解析模型能力和思考等级、捕获工作区上下文并检查输入预算。同一会话同时只能有一条活动回复，其他会话可独立运行。
3. [SQLite 会话存储](../../src/main/ai/session/sqlite-session-store.ts)在范式化的 `sessions.db`（[`0001_mvcc_session_store`](../../src/main/data/sessions/migrations.ts)）中开启 MVCC 事务。[SessionRuns](../../src/main/ai/session/runs.ts) 在 `session_leases` 中获取带纪元防护的 `run` 租约（`run` / `compaction` / `delete` 租约纪元），为新回合固定最新检查点、记录执行配置，将消息正文存入去重的 [CAS Blob 存储](../../src/main/data/cas-blob-store.ts)（`blobs`，>= 2 KiB 自动 gzip 压缩），并在同一事务中消费匹配的追问队首。准备期间切换的默认模型对后续新回合生效；重试沿用原配置和原检查点。[Models](../../src/main/ai/models/models.ts) 允许修正 API 密钥，但原模型或端点变更会阻止重试。详见[存储与持久性](storage-and-durability.zh-CN.md)。
4. [服务商工厂](../../packages/ai-providers/src/create-provider.ts)在适配器序列化前规整历史。[模型循环](../../packages/agent-core/src/loop/model-loop.ts)收集[助手响应流](../../packages/agent-core/src/loop/assistant-stream.ts)，将模型步骤写入 `model_steps`，再[派发可执行调用](../../packages/agent-core/src/loop/tool-batch.ts)。若模型同时请求读取 A 和 B 而 B 先完成，桌面端会立即记录并显示 B，下一步模型仍按 A、B 顺序接收结果；恢复时[工具重放](../../packages/coding-agent/src/session/tool-replay.ts)还原相同顺序。[标题生成](../../packages/coding-agent/src/runtime/title-generator.ts)使用独立请求，不影响正文回复。

## 2. 回复进行中如何改变方向

| 操作 | 何时生效，如何保存 |
| --- | --- |
| 继续输入 | 文字留在草稿里。切换会话后，原会话仍可继续运行。 |
| **Steer** 本轮纠正 | 把纯文本补充交给当前尝试。每次尝试最多 32 条，每条去首尾空白后最多 8,192 个 UTF-16 单元。窗口、会话、请求与客户端更新 ID 共同标识提交，确认同一内容时复用该 ID。 |
| **Queue** 排队跟进 · Ctrl+Enter 或 Cmd+Enter | 另存一条纯文本，稍后开启新回合。每个会话最多 10 条，每条最多 65,536 个 UTF-16 单元。支持编辑、排序、删除或暂停，投递时采用当时的会话选项。 |
| **Stop** 停止 | 取消待处理的审批，向在途工作发出停止信号。等结算确认后再发送；已发生的改动需回到工作区核实。 |

纠正从 `pending` 进入 `applied` 或 `expired`。Mico 等待当前模型步骤和整批工具（含审批）结束，按到达顺序放入下一次请求，在预算检查通过后、派发前记录已应用。即使模型刚给出纯文本结论，收到纠正后也可继续一步。**已应用仅表示进入准备好的请求。** 服务商仍可能投递失败，模型也可能未照做。未用上的纠正随本次尝试过期。

排队消息在准入前不进入模型历史。运行中的会话在上一条回复成功后投递队首；编辑期间暂缓，取消、失败或重开后暂停直至 **Resume queue**。准入事务会原子复核队首 ID 与正文并移除该项，准入失败则保留在队列中。两条队列的状态机均由 [`SteeringQueue.tla`](../../packages/coding-agent/models/SteeringQueue.tla) 与 [`FollowUpQueue.tla`](../../packages/coding-agent/models/FollowUpQueue.tla) 形式化验证。

[纠正日志](../../src/main/ai/session/journal/steering.ts) · [队列存储](../../src/main/ai/session/follow-ups.ts) · [队列投递](../../src/renderer/hooks/chat/follow-up-queue.ts)

## 3. 模型究竟能看到什么

[回合上下文构建器](../../packages/coding-agent/src/runtime/turn/context.ts)按缓存友好的环形层级组装请求，使输入未变时服务商可复用字节稳定的前缀。详见[上下文组装与 MCP 审批图](../diagrams/mico-context-assembly.zh-CN.html)与[上下文与记忆](context-and-memory.zh-CN.md)。

| 位置 | 具体内容 |
| --- | --- |
| **Ring-1 静态前缀**（历史之前） | 由 [`buildSystemPrompt`](../../packages/coding-agent/src/prompt/system-prompt.ts) 生成的系统规则（`PromptPreset`：`minimal`、`frontier` 或桌面默认 `standard`），紧随带来源归属的根目录项目指导（依次查找 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md`，上限 64 KiB，超过 32 KiB 触发 Map-not-Manual 膨胀诊断）、L0 `mcpServerMap`（<= 1.5 KiB）、项目参考资料以及可选的 L0 公平注水 `SkillCatalog` 领域地图（<= 4 KiB 完整/项目行，或 <= 1 KiB 领域聚类回退）。工具定义随请求发送，每次调用由运行时校验权限。 |
| **隔离约束块** | 持久化在 MVCC 存储中的 `<session-constraints>`，置于有损检查点之外，使权威用户约束在压缩后依然生效，同时忽略用户文本或工具输出中伪造的同名标签。 |
| **截至本轮请求** | 已固定的检查点（如果有）、未覆盖历史、本轮用户消息及显式调用的技能指令。[重放模块](../../src/main/ai/session/journal/replay.ts)以 `turnContextEnd` 标记该边界。 |
| **本轮边界处** | 回合级动态附加项：临时性的 MCP 不可用提示（故意移出 Ring-1 以防故障击穿提示词缓存）、Hybrid BM25 技能建议、符合条件的任务交接以及作用域记忆索引。它们位于本次尝试的工具交互与纠正之前。 |
| **继续执行时** | `Read`、`Edit` 或 `Write` 成功后，惰性锁存子目录 `AGENTS.md`（单文件 <= 16 KiB）以及前端文件（`.tsx`/`.jsx`/`.css`/`.scss`/`.sass`/`.less`/`.vue`/`.svelte`）对应的 `DESIGN.md` 设计令牌摘要（<= 4 KiB），并插入安全槽位避免拆散工具调用/结果配对。瞬态运行时计量与预算提醒追加在尾部，不写入持久化历史。 |

第一步将记忆计入基础估算，再依次用剩余空间容纳静态技能目录、任务交接与本轮技能建议，并在本次尝试中保持该选择。首次编辑前必须遵守的规则应写在[根目录项目指导](../../packages/coding-agent/src/workspace/project-guidance.ts)：编辑之后才发现的子目录指导无法追溯约束已完成操作。

### 查找并调用技能

Mico 将目录中的技能描述上限设为 1,024 个 UTF-16 单元，同时保留完整 `SKILL.md` 供查阅；为兼容跨客户端技能文档，接受字符串或字符串列表形式的 `allowed-tools`（实际工具权限与审批仍严格遵循 Mico 的设置与钩子）。完整契约见[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)。

1. **Stat-Gate 缓存、6 规则 Lint 与信任分级。** [快照构建器](../../packages/coding-agent/src/skills/snapshot.ts)在 `dev`/`ino`/`mtime`/`size` stat 闸门后缓存已解析文档（最多 2,048 条 / 16 MiB），并将元数据镜像到 SQLite [`catalog.db`](../../src/main/data/catalog/catalog-store.ts) 供 FTS5 检索。项目根目录优先于同名用户技能，禁用优胜项不会启用被遮蔽副本。每个技能都会经过 6 规则静态 [Linter](../../packages/coding-agent/src/skills/lint.ts)（`name-matches-folder`、`desc-max-length`、`desc-has-use-when`、`desc-has-negative-trigger`、`body-max-lines` <= 500、`excessive-verification`）、仅限正向子句的 TF-IDF 余弦冲突检测（阈值 `0.45`，先剥离负向触发句）以及静态[信任分级](../../packages/coding-agent/src/skills/trust.ts)（`SAFE`、`CAUTION`、`UNSAFE`、`REJECT`）。凡评定为 `REJECT`（下载并执行、密钥外泄、Shell 持久化、提示词注入、隐藏双向/零宽控制符）的技能均**自动禁用模型调用**，并在 **Settings → Skills** 显示诊断。
2. **L0 领域地图与本轮建议。** [目录模块](../../packages/coding-agent/src/prompt/agent-instructions.ts)在 4 KiB 内列出允许模型调用的技能；放不下时优先列出项目子集，否则回退为 <= 1 KiB 的公平注水领域聚类地图（而非直接留空）。未显式调用技能时，Hybrid BM25 可用本轮请求前 8,192 个 UTF-16 单元，在独立 2 KiB 额度内建议最多 3 个候选。建议不授予权限。
3. **分面检索与适用性闸门加载。** [`SearchSkills`](../../packages/coding-agent/src/tools/skill-tools.ts) 使用 Hybrid BM25 排序并支持 `scope`（`project` | `user`）、`domain` 与 `trustGrade` 分面过滤（每页最多 16 KiB）。`LoadSkill` 返回指令（最多 256 KiB），并在开头附加适用性闸门提醒，要求核查前置条件、跳过无关检查项。`ReadSkillResource` 读取技能目录内相对路径 UTF-8 文本（最多 48 KiB）。这些工具均不能执行脚本。
4. **显式 `$` 调用。** 使用 **$** 选择允许用户调用的技能会直接附带其指令，并仅为该精确 ID 授予本次请求的手动访问权限。重试复用已接受指令，开启新回合才会读取更新。

### 保存可复用流程

若希望在修复非直观问题（如 Windows 路径分隔符不一致）后收到沉淀建议，请开启 **Settings → Skills → Suggest reusable skills**（默认关闭）并保持 **Workspace · .agents** 启用。

在桌面端完整工作区配置下，`Edit` 或 `Write` 成功后紧跟一次可识别的通过态 `Bash` 检查（如 `pnpm test`，排除 `pnpm test || true` 这类掩盖退出码的命令）会触发一次提醒；保存前再次修改文件会关闭该窗口。批准 [`SaveSkill`](../../packages/coding-agent/src/tools/save-skill.ts) 前请核对提案（即使开启 `acceptEdits` 也必须审批）。弹窗前，`SaveSkill` 执行 **4 道校验闸门**：

1. 知识安全扫描（`unsafeKnowledgeReason`）与受保护规范路径验证。
2. 静态信任分级（`gradeSkillTrust`）——拦截 `REJECT`。
3. 静态技能 Lint（`lintSkillDocument`）——拦截 `error` 级违规。
4. 与现有项目技能的正向 TF-IDF 冲突检测（阈值 `0.45`）。

批准后以独占方式（`wx`、`0o600`）创建 `.agents/skills/learned-<name>/SKILL.md`（带 `disable-model-invocation: true`），绝不覆盖已有文件；后续回合手动选择 `$learned-<name>` 调用。

## 4. 为调查选择合适的工具

| 已知条件 | 代理可以怎么做 |
| --- | --- |
| 已知文件或搜索条件 | [`Read`](../../packages/coding-agent/src/tools/filesystem/read-tool.ts) 接受 1-based `offset`，每页最多 2,000 个完整行或 256 KiB。未指定范围读取大文件（> 24 KiB 或 > 500 行）时，覆盖 **29** 种扩展名（[`symbol-outline.ts`](../../packages/coding-agent/src/workspace/symbol-outline.ts)：11 种核心代码 + 7 种扩展代码 + 11 种文档/配置/标记格式）返回最多 40 行原样头部（<= 8 KiB）与最多 80 个符号行号范围的 JumpTable。8 类高噪声锁文件（`pnpm-lock.yaml`、`package-lock.json`、`yarn.lock`、`Cargo.lock`、`bun.lock`、`composer.lock`、`poetry.lock`、`Gemfile.lock`）要求 `limit` <= 200 或改用 `Grep`。`Glob` 查找路径；独立安全调用可并发执行。 |
| 需要运行检查或查看命令输出 | [`Bash`](../../packages/coding-agent/src/tools/bash-tool.ts) 在过滤环境变量的非登录 Shell 中前台执行，流式输出去除 ANSI 转义码的文本。内联采集保留首尾共 256 KiB；超出时通过 **512 KiB 溢写前 CAS 采集**将完整输出落库，并在截断提示中附带持久化 `ReadToolResult` 句柄。 |
| 下一步路径依赖上一步结果 | [`RunToolProgram`](../../packages/coding-agent/src/tools/tool-program.ts) 在本地串联 1–8 个只读步骤，最终结果限 16 KiB。 |
| 多个问题可以独立调查 | [`DelegateResearch`](../../packages/coding-agent/src/tools/delegate-research-tool.ts) 启动带 Premise-Guard 校验和可选 KV-Cache `fork` 模式的只读子代理。 |
| 文件变动或输出截断后需回看原文 | [`ReadToolResult`](../../packages/coding-agent/src/tools/read-tool-result.ts) 在持久化 CAS 索引中检索或切片，无需重复执行原工具。核实文件现状请用 `Read`。 |
| 用户已授权修复 | [`Edit`](../../packages/coding-agent/src/tools/filesystem/edit-tool.ts) 先精确匹配再保守模糊匹配，保留 UTF-8 BOM 与换行符；[`Write`](../../packages/coding-agent/src/tools/filesystem/write-tool.ts) 创建或替换文件。同路径改动经 [`FileMutationQueue`](../../packages/coding-agent/src/tools/filesystem/file-mutation-queue.ts) 串行化。语法检查不能证明行为正确，应核对 diff 并通过 `Bash` 运行测试。 |

### 依赖上一步结果的读取

假设 `ci/latest.txt` 第一行是失败日志的相对路径：

```json
{
  "steps": [
    { "tool": "Read", "input": { "file_path": "ci/latest.txt" }, "select": { "take": 1 } },
    { "tool": "Read", "input": { "file_path": { "from_step": 1 } }, "select": { "contains": "AssertionError", "take": 5 } }
  ]
}
```

`from_step` 从 1 开始编号，传递字符串不超过 4,096 个 UTF-16 单元。前向或自引用在读文件和审批前即被拒绝。每步均校验解析后参数、路径、钩子与权限；筛选按字面 `contains`、`skip`、`take` 与可选 `count` 执行。

### 委派独立调查

[`DelegateResearch`](../../packages/coding-agent/src/tools/delegate-research-tool.ts) 运行隔离或分叉只读子代理（即便 `fork` 继承父代理的 Token-0 工具声明以保持 KV-Cache 前缀一致，执行层仍严格限定仅允许 `Read`、`Glob`、`Grep`）。

- **Premise-Guard 前提守卫。** 派发前，若任务文本出现未标注来源的 `Fact:` 或 `Memory:` 行且未提供 `[checked: path:line]`、`[memory: scope/key]`、`[hypothesis]` 标签或结构化 `premises` 数组，将失败关闭拒绝。只要提供了 `[memory: ...]` 前提，子代理必须在报告末尾输出 `Premise Verdicts:` 小节，逐项标记 `confirmed`、`contradicted (evidence)` 或 `not checked`。
- **隔离模式与 `fork` 模式。** 默认 `isolated` 模式仅发送任务与项目指导（32,000 token 预算）。`fork` 模式深拷贝父代理已结算前缀（剥离未结算的工具调用尾消息）并复用父工具定义与 `sessionId` 以命中 KV 缓存（默认 128,000 token 预算）；前缀过冷、不可用或受限时自动回退到隔离模式。
- **限额与结算。** 默认上限：每次调用 3 题、每父尝试 6 个子代理、5 个模型步（4 轮读取、8 次读取调用）、单次读取历史 4,096 字节、流序列化 512 KiB、每份报告 8,192 UTF-16 单元、超时 120 秒。报告按分派顺序返回；取消向下传播并等待收尾（由 [`DelegateResearch.tla`](../../packages/coding-agent/models/DelegateResearch.tla) 验证）。

[工作区工具](../../packages/coding-agent/src/tools/workspace-tools.ts) · [工具、技能与 MCP](tools-skills-mcp.zh-CN.md)

## 5. 授权与外部工具

桌面宿主在派发前记录工具意图。[批量调度器](../../packages/coding-agent/src/tools/execution/batch.ts)保存输入快照，并在 [beforeToolCall 钩子](../../packages/coding-agent/src/tools/execution/interceptors.ts)改写参数时重判并发资格；钩子异常或超时均失败关闭。[注册表](../../packages/coding-agent/src/tools/registry.ts)准备最终参数、核查权限，并在副作用发生前记录启动事件。[ToolApprovals](../../src/main/ai/session/approvals.ts) 仅接受发起窗口的决定（由 [`ApprovalSenderLifecycle.tla`](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla) 验证）；[渲染端队列](../../src/renderer/hooks/chat/pending-approvals.ts)独立于会话流跟踪待审批卡片。

| 操作 | 执行前应核查的内容 |
| --- | --- |
| 本地文件 | [路径策略](../../packages/coding-agent/src/tools/path-policy.ts)校验请求路径与规范真实路径，并在审批后复检。`acceptEdits` 覆盖普通工作区写入，但项目指导、技能目录、钩子、构建配置和 Shell 启动文件始终受保护。 |
| 命令 | `Bash` 在过滤环境的非登录 Shell 运行，两种模式默认均需审批。宿主可选配自动放行已分类安全命令、阻断危险命令或启用操作系统沙箱（`seatbelt`/`bwrap`）。失败后需检查工作区。 |
| 持久修改 | `RememberMemory`、`ForgetMemory` 与 `SaveSkill` 在两种模式下均需审批。测试通过、已存偏好或本轮纠正都不授予写入权限。 |
| 拒绝 | [权限层](../../packages/coding-agent/src/tools/permissions.ts)在同一尝试内抑制相同工具和参数的重复弹窗（含嵌套读取）。请求变更后按[策略](../../packages/coding-agent/src/tools/permission-policy.ts)重新评估。 |
| **致命三元组（Lethal Trifecta）守卫** | 当会话**同时**读取过私密工作区/记忆数据（`Read`、`SearchMemory`、`Grep` 或封闭世界 MCP）**且**摄取过不可信开放世界 MCP 输出（`openWorldHint !== false`）时，后续任何非只读开放世界 `CallMcpTool` 都会强制弹出 Lethal Trifecta 风险确认警告。 |

### MCP

Mico 在项目会话中开放你勾选的 MCP 工具。配置阶段审核服务器，执行阶段**在两种权限模式下都逐次单独审批外部调用**。服务器配置明文存于 `mcp-servers.json`（上限 16 MiB——切勿在连接字段填入密钥，不支持 OAuth 与自定义授权头），并将启用工具镜像至 [`catalog.db`](../../src/main/data/catalog/catalog-store.ts) 供 FTS5 检索。

[上下文组装交互图](../diagrams/mico-context-assembly.zh-CN.html) · [工具、技能与 MCP](tools-skills-mcp.zh-CN.md) · [接入编程代理](../../packages/coding-agent/README.zh-CN.md#接入-mcp-工具)

#### 发现、检索与 Presenter 防火墙

- **添加与导入。** 在 **Settings → MCP servers → Add server** 配置 Streamable HTTP（HTTPS，或仅限 `localhost`/`127.0.0.1`/`[::1]` 的 HTTP，不跟随重定向、不带浏览器凭据）或本地 stdio（经原生确认，在你用户主目录无沙箱运行）。**Import JSON → Preview**（[`import-servers.tsx`](../../src/renderer/components/settings/mcp/import-servers.tsx)）支持 `mcpServers` 中 1–64 个命名条目（不含请求头、环境变量和密钥）。更改目标或重新发现会清空草稿选择；保存改动、关闭开关或移除前原权限保持生效。
- **双元工具声明。** Token-0 仅声明 `SearchMcpTools` 与 `CallMcpTool`，无论连接多少外部工具，提示词前缀始终字节稳定。[`SearchMcpTools`](../../packages/coding-agent/src/tools/mcp-tools.ts) 在本地通过 Hybrid BM25 检索已启用工具，支持 `namespace`、`serverId`、`serverName`、`readOnly`、`excludeDestructive`、`openWorld`、`exactTool` 与 `includeSchema` 分面。超过 16 个工具或 12 KiB 参数定义时，多命中关键词搜索默认延迟 schema 并返回 5 条摘要；传入 `serverId`、`exactTool` 和 `includeSchema: true` 获取完整 schema。
- **出站 Presenter 防火墙与 CAS 溢写。** `CallMcpTool` 在审批前校验配置版本与 <= 16 KiB 参数。返回结果严格按序经过 Presenter 防火墙：**密钥脱敏**（PEM 私钥与常见 Bearer/API 令牌）→ 可选 **`extract`** JSON 字段投影（最多 32 条点分/数组路径）→ **空字段裁剪** → **12 KiB 内联上限**（32 KiB 封包上限）。发生截断时，脱敏后的完整输出溢写到持久化 CAS 存储并返回 24 位十六进制 `handle` 供 `ReadToolResult` 回读。描述、schema 与返回值一律视为不可信数据。

#### 双协议、热 TTL 复验与 SERF 错误

- **双协议与连接池单飞队列。** [`Connection`](../../src/main/ai/mcp/connection.ts) 优先协商现代无状态 `2026-07-28` MCP 协议（`Mcp-Name` 与镜像 `Mcp-Param-*` 头仅限定于 `tools/call`），仅在首次探测时回退传统有状态会话初始化。已批准调用按服务器与配置版本单飞排队，支持按服务器配置 **5s–120s** 超时（默认 **30s**）；连接空闲 5 分钟回收（`DELETE` 清理限 3 秒，退出等待限 5 秒）。
- **60 秒热 TTL 快路径 vs 强制实时复验。** 派发前，[`McpServers`](../../src/main/ai/mcp/servers.ts) 核验服务器身份、版本与工具定义。对于**非破坏性工具**（`destructiveHint === false`），若连接池热启动且已验证、未标脏且在 **60 秒热 TTL**（`DEFAULT_CATALOG_TTL_MS`）内，可跳过冗余 `tools/list`；而任何**破坏性**（默认 `destructiveHint !== false`，失败关闭）、**冷启动**、**已标脏**（`catalogDirty`）或**已过期**调用都必须先做实时复验（由 [`McpCallRevalidation.tla`](../../src/main/ai/mcp/models/McpCallRevalidation.tla) 验证）。派发前复用连接故障允许重连一次；已派发调用永不自动重放。
- **SERF 错误分类。** 失败统一归一化为 9 类有界结构化错误包：`validation`、`auth`、`rate_limit`、`timeout`、`transport`、`tool_error`、`schema_drift`、`not_found`、`unknown`。

| 范围 | 当前限制 |
| --- | --- |
| [保存配置](../../src/shared/ipc/schemas/mcp.ts) | **64** 台服务器、跨服务器共 **2,048** 个已选工具、**16 MiB** `mcp-servers.json`（+ `catalog.db` FTS5 镜像）。 |
| 单台服务器发现上限 | **512** 个上报工具（含被排除项）、**64** 页、**2 MiB** 目录。 |
| 超时与连接池 | 单服务器可配 **5s–120s**（默认 **30s**）；**60s** 热目录 TTL；**5 分钟**空闲回收。 |
| [输入校验](../../src/main/ai/mcp/tool-input.ts) | 对象 schema 上限 16 KiB、128 节点、深度 8；1–64 字符 ASCII 属性名；不支持正则/引用/组合。 |
| [模型可见工具](../../packages/coding-agent/src/tools/mcp-tools.ts) | 16 KiB 调用参数；最多 32 条 `extract` 路径；32 KiB 搜索/结果封包；12 KiB 内联 Presenter 上限。 |

## 6. 输入越来越长时会发生什么

[上下文估算器](../../packages/coding-agent/src/context/context-estimator.ts)按启发式统计消息与工具（每 4 个 ASCII 码点 1 token、每个非 ASCII 码点 1 token），并结合服务商上报的实际输入 token 按会话更新 **EMA Token 校准乘子**（`alpha = 0.3`，钳位在 `[0.6, 1.8]`）。

**确定请求额度。** 已知[模型窗口](../../packages/coding-agent/src/contracts/context-budget.ts)替代桌面端 48,000 估算 token 回退值，预留配置的 `maxTokens`（未设时取窗口四分之一向上取整，上限 16,384）。新回合前，[自动压缩准入](../../packages/coding-agent/src/runtime/compaction/automatic.ts)从上次上报用量中扣除已回收的观察 token；若仍需压缩且通过缓存重建 ROI 闸门与 3 次失败熔断器，则在记录本轮用户消息前做一次摘要并重新测量。

**回合执行期间**，[请求投影](../../packages/coding-agent/src/context/provider-input.ts)在副本上依次运行 **4 阶段降压流水线**（详见[上下文与记忆](context-and-memory.zh-CN.md)）：

1. **阶段 1 — 准入裁顶、确定性压缩、去重与空闲清扫。** 应用工具历史上限（默认 64 KiB，入队观察 32 KiB）。缩短结构化 JSON 使用 [`smart-crusher.ts`](../../packages/coding-agent/src/context/smart-crusher.ts)（保留键名、高熵标识与数组边界样本）；缩短 diff、grep 列表与测试/构建日志使用 [`log-crusher.ts`](../../packages/coding-agent/src/context/log-crusher.ts)（原样保留因果报错、堆栈与汇总行）。> 512 字节的重复结果折叠为共享 CAS 句柄的 128 字节预览；配额单调锁存不反弹；缓存 TTL 过期后将冷旧观察（>= 2 步前）清扫至 512 字节。
2. **阶段 2 — 锯齿式降压回收（75% / 85%）。** 超预算时，第一阶段成批将非最新批次的旧观察压缩至预算 **75%**（遵守 2 步热窗口：冷非错 → 冷报错 → 热小项 → 热大项 → 热报错），一次前缀改写换取多步缓存稳定；第二阶段按时间顺序二分缩短至预算 **85%**（先非错后最新批次报错）。回溯改写会使受影响的 OpenAI Responses 续接 ID 失效。
3. **阶段 3 — 零 LLM 剪枝与写入归档。** `snipSupersededExplorations` 将目标文件后续已被修改或重读的旧只读 `Read`/`Glob`/`Grep` 观察零模型调用折叠为单行 CAS 句柄回执；仍超限时，`archiveWrites` 将已结算配对的 `Write`/`Edit` 参数替换为路径与不可执行的 `archivedArguments` 引用（日志保留原文）。
4. **阶段 4 — 模型主动折叠（`FoldContext`）。** 模型可调用 [`FoldContext`](../../packages/coding-agent/src/tools/fold-context-tool.ts) 提交 `spanKey`、精炼 `gist`（<= 2,048 字符）及可选 `coveredToolCallIds`，在不改写持久化历史的前提下折叠已完成的探索片段，原始观察仍可通过 `ReadToolResult` 回读。若必要输入仍超限，则在发送前停止，便于检查已完成操作、执行 `/compact` 后继续。

### 回读当时的原始结果

缩短预览、`Bash` 512 KiB 溢写前采集、`CallMcpTool` 溢写输出、归档编辑参数与折叠片段均携带 24 位十六进制 CAS 句柄（`ReadToolResult handle=…`）。桌面端的 [`TurnObservations`](../../packages/coding-agent/src/context/observations.ts) 由**持久化 SQLite CAS + FTS5 存储**（`sessions.db` 中的 `blobs`、`artifact_handles`、`artifact_chunks`、`artifact_chunks_fts`）支撑，重启后依然有效，覆盖 `Read`、`Glob`、`Grep`、`Bash`、`RunToolProgram`、已归档编辑与溢写的 `CallMcpTool` 输出。

[`ReadToolResult`](../../packages/coding-agent/src/tools/read-tool-result.ts) 永不重跑原工具，支持 **4 种检索模式**：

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

会话空闲时使用 `/compact`。桌面[压缩器](../../packages/coding-agent/src/runtime/compaction/compactor.ts)处理手动与自动压缩，与[工作区 Harness](../../packages/coding-agent/src/harness/compaction.ts) 共用[摘要生成器](../../packages/coding-agent/src/context/compaction/summarizer.ts)，两端各自运行 `onBeforeCompact` / `onAfterCompact` 钩子。

![只追加 SessionTree、JsonlSessionStore 与安全切点压缩](../diagrams/harness/04-session-tree-compaction.zh-CN.svg)

*工作区 Harness 使用会话树，桌面端基于 SQLite 已完成历史记录检查点；两者均确保重放边界两侧工具调用与结果成对完整。*

1. **覆盖范围、ROI 闸门与 3 次失败熔断器。** 从最新检查点向后选择安全完成前缀（存在更早未覆盖历史且最近完整回合 <= 8,000 估算 token 时可保留在摘要外）。对软性自动触发，**缓存重建 ROI 闸门**（`cut-point.ts`）在剩余步数 <= 2 或 KV 缓存重建成本高于预期收益时跳过压缩；硬性模型窗口保护始终优先于 ROI。自动压缩连续失败 3 次触发**熔断器**（`MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES = 3`），暂停自动压缩直至手动 `/compact` 或重置。
2. **5 类 TypeCompact 分诊与持久约束合并。** [切点提取器](../../packages/coding-agent/src/context/compaction/cut-point.ts)将用户陈述分为 5 类（`constraint`、`procedural`、`preference`、`belief`、`episodic`），将已持久化的 MVCC `session_constraints` 与经验证的检查点约束合并（忽略代码块、工具输出与伪造标签；最多 12 条 / 每条 240 字 / 合计 1,600 字），并提取文件活动、`<verified-dead-ends>` 与 `<eviction-landmarks>`（最多 16 个保留 CAS 句柄）。新发现的约束同步写入持久化 `session_constraints`，使其在后续压缩中继续隔离于 `<session-constraints>`。
3. **热缓存前缀 vs JSONL 回退规划。** 条件满足时（同模型且无扩展自定义指令），热缓存压缩复用在线前缀并设 `toolChoice: 'none'`（默认 128,000 token / 1 MiB 上限）；否则切换为有序 [JSONL 分批](../../packages/coding-agent/src/context/compaction/summary-input.ts)（省略推理，每批 32,000 token，源数据上限 8 MiB，最多 4 次溢出折半、总计 64 次请求）。在 `maxSummaryChars`（默认 20,000）内，优先为约束、文件活动、`<verified-dead-ends>` 与 `<eviction-landmarks>` 预留空间，再容纳模型正文。
4. **确定性校验与虚假通过声明清洗。** 提交前，[`validateCompactionSummary`](../../packages/coding-agent/src/context/compaction/summarizer.ts) 逐项校验非空正文、必留约束、已修改文件、不存在捏造路径，以及是否存在与未解决失败 `Bash` 检查矛盾的虚假通过声明——并确定性清除虚假通过子句、追加显式未解决失败提示。
5. **原子提交。** 桌面端复核覆盖范围、源摘要值与执行配置后，经[检查点日志](../../src/main/ai/session/journal/checkpoints.ts)写入检查点。失败或取消保持原检查点不变；重放清除可能拉回已覆盖历史的续接 ID，同时保留合法签名推理。

## 8. 记忆、任务进度与日志

在 CI 案例中，「Windows 路径断言失败」属于本会话任务交接；「本项目构建 Windows 固定用该命令」属于经审批的项目记忆；命令原始输出属于会话日志与 CAS Blob 存储。详见[上下文与记忆](context-and-memory.zh-CN.md)与[存储与持久性](storage-and-durability.zh-CN.md)。

| 记录 | 适用范围与更新规则 |
| --- | --- |
| 工具日志与 CAS | [执行事实](../../src/main/ai/session/journal/tool-journal.ts)归属对应尝试；缩短模型视图绝不篡改持久化记录或 Blob。 |
| **PlanFence v2** 任务交接 | [`RecordTaskProgress`](../../packages/coding-agent/src/tools/task-progress-tool.ts) 替换本会话的 `goal`、`completed`、`next` 与 `blockers`，记录 `.git/HEAD`、文件及 **`#symbol`** 片段 SHA-256 指纹（> 1 MiB 文件用大小与修改时间）以及 **`memoryDependencies`**（`scope`/`key`/`revision`）。`ReadTaskProgress` 与检查点后自动提醒会检测变更文件、变动符号或漂移的记忆版本（经 `checkRevisions()`）。生效的纠正会使旧提醒失效，直至重新记录进度。 |
| 双时态 MVCC 记忆 | 存于工作区外 SQLite [`memory.db`](../../src/main/data/memory/migrations.ts)（`0001_memory_mvcc_bitemporal`）：每个作用域（`user` 或 `project`）上限 **10,000 条活动记录**与 1,000 个墓碑标记，单条正文 <= 4 KiB。每次写入分配单调 `commit_seq` 并追加不可变 `memory_versions` 行（支持 `getVersionHistory`、`asOf`、非破坏性 `rollback`），由 [`MemoryStoreMvcc.tla`](../../src/main/ai/memory/models/MemoryStoreMvcc.tla) 验证。 |
| 检查点 | 单个会话已完成前缀的有损摘要，不保存偏好也不授予命令权限。 |

### 保存的知识如何进入请求

* **预览与快照隔离。** **Settings → Memory** 支持预览召回并配置自动召回、项目纳入与主题上限（0–3）。`openContext()` 固定 `snapshotCommitSeq` 提供回合快照隔离与读己之写，`checkRevisions()` 则查询实时头版本支撑 PlanFence v2。
* **4 槽位 TypeRetrieve + `taskPhase` + Hybrid BM25。** [召回引擎](../../src/main/ai/memory/recall.ts)对长请求兼取首尾（<= 4,096 UTF-16 单元），确定性分类 `taskPhase`（`planning_or_qa`、`focused_execution`、`verification`），大语料先经 `memory_fts` 预筛前 64 条，再以 Hybrid BM25 精排（非对称词干、中英文停用词、中文双字、1 编辑 Damerau-Levenshtein 拼写容错、40 字符邻近加权与漂移惩罚）。在 **8 KiB** 预算内按 4 槽位装填：**Slot 0** 固定 `constraint`/`hard_guardrail`（专留 2.5 KiB）→ **Slot 1** 显式提及键 → **Slot 2** 条件 `preference`/`default_policy` → **Slot 3** BM25 主题（`procedural`、`belief` 及 `planning_or_qa` 下的 `episodic`）。项目键先于排除拒绝项遮蔽共享键。
* **6 状态证据核验与编辑前提示。** [证据核验](../../src/main/ai/memory/evidence.ts)将绑定的文件/符号分为 6 态：`fresh`、`moved`（归一化 token SHA 一致或 >= 0.92 token Jaccard 唯一匹配同文件符号）、`changed`、`unresolved`、`missing`、`unverified`。成功执行 **`Read`**（以及未经 `Read` 直接 `Edit`/`Write` 时的回退）时，[`forFilePath`](../../src/main/ai/memory/memories.ts) 返回最多 **3** 条路径绑定候选，并按会话每路径去重注入最多 **2** 行编辑前提示（已拒绝项标注为反例警告）。
* **检索、污点加固与兄弟键清扫。** `SearchMemory` 检索完整记录（默认 10 条、上限 20 条 / 16 KiB）并返回证据优先的 `abstained`、`unmatchedTerms` 与 `corpusMissing`。写入在两种模式下均需审批、强制乐观并发（`expectedRevision`）并通过[安全检查](../../src/main/ai/memory/safety.ts)。**污点加固**强制给代理写入打标 `sourceKind: 'assistant'` 与上下文 `taintLevel`，并在 `untrusted_context` 下禁止写入 `hard_guardrail`（界面保存打标 `sourceKind: 'user'`）。`ForgetMemory` 执行 FTS5 **兄弟键清扫**，在回执中返回最多 5 个词项重叠的 `relatedActiveKeys`，避免遗留过期关联规则。不存在后台自动提取。

[记忆契约](../../packages/coding-agent/src/memory/schema.ts) · [版本过滤](../../packages/coding-agent/src/memory/reference.ts) · [记忆存储](../../src/main/ai/memory/memories.ts)

## 9. 流式显示、重试与恢复

[显示组装器](../../packages/coding-agent/src/presentation/display.ts)会在工具调用与生效纠正前后拆分正文，即便服务商复用同一流 ID。渲染端按最多 16 ms 或 4,096 UTF-16 单元合批文本，并以 50 ms 节流订阅[会话记录](../../src/renderer/hooks/chat/conversation-transcript.ts)；[活动状态](../../src/renderer/hooks/chat/use-chat-activity.ts)独立跟踪在途回复与压缩任务。

| 遇到的情况 | Mico 如何处理 |
| --- | --- |
| 首个流分片前的临时服务商故障 | 在共享额度内[重试已准备步骤](../../packages/agent-core/src/loop/model-step-retry.ts)（默认每次尝试 4 次，保留已结算工具，由 [`ModelStepRetry.tla`](../../packages/agent-core/models/ModelStepRetry.tla) 验证）。流内 `overloaded_error` 归为可重试 `rate_limit`；HTTP 429 配额/计费耗尽为不可重试 `quota`；`maxRetryAfterMs` 拒绝过长等待。流开始后失败不自动重试。 |
| 服务商报告输出长度上限 | 无工具调用时允许续写一次，再次触限则失败。截断的工具调用不执行，直接以错误结算供模型精简重试。 |
| 达到 `maxSteps` 上限 | 准备下一步前抛出 `StepLimitError`（`CodingAgent` 中映射为 `step_limit`）。 |
| 重复或交替工具失败 | [循环守卫](../../packages/agent-core/src/loop/repeated-tool-failures.ts)（由 [`RepeatedToolFailures.tla`](../../packages/agent-core/models/RepeatedToolFailures.tla) 验证）跟踪连续相同失败批次及 20 条失败滑动窗口：3 次警告、5 次禁用工具（仍保留工具声明维持缓存），成功后清理对应目标失败计数。 |
| 连续三轮单操作修改同一路径 | 工具与预算允许时，提醒模型检查 diff 并验证行为。 |
| 准备卡住或用户取消 | 释放只读等待并等待已启动工具结算；未知结果在核实对账前阻止不安全重试。 |
| 应用重启或工具执行中崩溃 | [启动流程](../../src/main/main.ts)在注册 IPC 前标记中断运行。范式化 [`tool_ledger`](../../src/main/data/sessions/migrations.ts) 维护 **8 种状态**：`accepted`、`started`、`settled`、`recorded`、`unknown_pending_reconcile`、`reconciled_completed`、`reconciled_failed`、`reconciled_not_executed`。未启动的 `accepted` 调用在[重放](../../src/main/ai/session/journal/replay.ts)时合成错误；中断的 `started` 调用转入 **`unknown_pending_reconcile`**，阻塞重试与压缩（[`runs.ts`](../../src/main/ai/session/runs.ts)，由 [`DurableJournal.tla`](../../packages/coding-agent/models/DurableJournal.tla) 验证），直至显式调用 [`reconcileToolExecution`](../../src/main/ai/session/sqlite-session-store.ts) 记录该工具属于 `completed`、`failed` 还是 `not_executed`。追问队列需手动恢复。 |

## 10. 如何检查一次运行

打开 **Runs** 查看状态、耗时、模型步骤、工具结果、纠正计数、检查点与可用用量（缺失用量保持 `null`/未知）。[诊断查询](../../src/main/ai/session/diagnostics.ts)直接在范式化表（`runs`、`model_steps`、`tool_ledger`、`turn_steering`、`context_checkpoints`、`compaction_notices`）上执行零扫描 SQLite CTE 聚合，无需扫描原始 JSON 事件载荷或按字节截断，输出精确计数（`sampled: false`），并配合 `getSessionCacheDiagnostics` 提供提示词缓存指标（`cachedInputTokens`、`cacheWriteTokens`、`cachedSteps`、`cacheWriteSteps`）。

运行 `/context` 可在会话内即时检查最近一次准入请求的估算详情（回复进行中亦可用）；该本地命令不创建回合也不请求模型。[上下文测量事件](../../packages/coding-agent/src/contracts/context-measurement.ts)报告校准后的输入估算、上限、`shortenedToolResults`、`archivedToolInputs`、`cacheHitRate`、根目录 `guidanceDiagnostics`（`AGENTS.md` > 32 KiB 膨胀告警）以及 **8 桶**可加总 Token 瀑布分布：

1. `systemAndTools`（含各工具声明 token 统计）
2. `workspaceGuidance`
3. `skillsAndMcpCatalog`
4. `recalledMemory`
5. `compactionCheckpoint`
6. `conversationText`
7. `toolObservations`
8. `reasoning`

仅凭运行完成不能证明诊断正确：应逐一核对失败断言、审批记录、纠正位置与任务交接状态。详见[评测与验证](evaluation-and-verification.zh-CN.md)及[架构契约](../design.md#main-ai-modules)。
