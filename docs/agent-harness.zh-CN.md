# Mico 如何执行一次编程会话

[English](agent-harness.md) · [渐进架构设计](harness-architecture.zh-CN.md) · [交互式架构浏览器](diagrams/harness-explorer.html) · [评测与资料来源](harness-evaluation.zh-CN.md) · [宿主接入指南](../packages/coding-agent/README.zh-CN.md)

你让 Mico「查一下 CI 为什么失败，先别改文件」。它读日志时，你得知 Linux 已经修好。要让它接下来只查 Windows，选 **Steer**。要等调查结束后再让它补回归测试，选 **Queue**。如果已有一笔写入正在等你审批，还要单独点 **Deny** 拒绝。

这些操作由编程代理的 Harness 协调。它负责准备模型请求、执行工具、记录结果，并在中断后恢复工作。理解它的关键是分清**界面正在显示什么、宿主已经保存什么、模型下一步能看到什么**。命令还没结束，界面就可以显示输出；工具返回的完整结果已经入库，模型却可能只收到一段预览和回读原文的入口。

快速跳转至[纠正与排队](#2-回复进行中如何改变方向) · [技能](#3-模型究竟能看到什么) · [工具与子代理](#4-为调查选择合适的工具) · [审批与 MCP](#5-授权与外部工具) · [输入预算](#6-输入越来越长时会发生什么) · [检查点](#7-检查点能保留什么) · [记忆与交接](#8-记忆任务进度与日志) · [中断恢复](#9-流式显示重试与恢复) · [运行详情](#10-如何检查一次运行)

## 1. 从一条消息到一次模型请求

一个会话包含多个用户回合。重试会让同一回合产生多次执行尝试。每次尝试又可以分成多个模型步骤，步骤之间可以执行工具。

![Turn 生命周期、失败关闭安全闸门与工具批处理](diagrams/harness/02-execution-workflow.zh-CN.svg)

*图中展示请求从准入、[授权](#5-授权与外部工具)、执行到结算的过程。[交互式架构浏览器](diagrams/harness-explorer.html)提供各阶段的源码链接。*

1. [输入框](../src/renderer/components/chat/composer/draft/composer-drafts.ts)还原长粘贴的正文。[传输层](../src/renderer/services/ai-transport/electron-chat-transport.ts)先订阅事件，再通过[预加载接口](../src/preload/desktop-api.ts)提交当前消息和选项，按请求 ID 筛选回复。[主进程 IPC](../src/main/ipc/register.ts)核实调用方并[校验请求](../src/main/ipc/define-channel.ts)，再交给[会话宿主](../src/main/ai/session/session-host.ts)从存储中重建历史。
2. [CodingAgent](../packages/coding-agent/src/runtime/coding-agent.ts)协调活动请求与摘要任务。[TurnExecutor](../packages/coding-agent/src/runtime/turn/executor.ts)管理回复生命周期，委托[回合准入](../packages/coding-agent/src/runtime/turn/admission.ts)解析模型能力和思考等级、捕获工作区上下文并检查待发送的请求。同一会话同时只能有一条活动回复，其他会话可以独立运行。
3. [SQLite 存储](../src/main/ai/session/sqlite-session-store.ts)开启事务。[SessionRuns](../src/main/ai/session/runs.ts)为新回合固定最新检查点、记录执行配置。如果请求来自追问队列，还会在同一事务中移除匹配的队首项。准备期间切换的默认模型对后续新回合生效。重试沿用原配置和原检查点。[Models](../src/main/ai/models/models.ts)允许修正 API 密钥，但原模型或端点变更会阻止重试。
4. [服务商工厂](../packages/ai-providers/src/create-provider.ts)在适配器序列化前规整历史。[模型循环](../packages/agent-core/src/loop/model-loop.ts)收集[助手响应流](../packages/agent-core/src/loop/assistant-stream.ts)，记录模型步骤，再[派发可执行的工具调用](../packages/agent-core/src/loop/tool-batch.ts)。如果模型同时请求读取 A 和 B，B 先完成，桌面端会立即记录并显示 B 的结果。下一步模型仍按 A、B 的顺序接收结果。恢复时，[工具重放](../packages/coding-agent/src/session/tool-replay.ts)也按该顺序重建结果。[标题生成](../packages/coding-agent/src/runtime/title-generator.ts)使用独立请求，失败不影响正文回复。

## 2. 回复进行中如何改变方向

| 操作 | 何时生效，如何保存 |
| --- | --- |
| 继续输入 | 文字留在草稿里。切换会话后，原会话仍可继续运行。 |
| **Steer** 本轮纠正 | 把纯文本补充交给当前尝试。每次尝试最多 32 条，每条去掉首尾空白后最多 8,192 个 UTF-16 单元。窗口、会话、请求和客户端更新 ID 共同标识这次提交。确认同一段内容时复用该 ID。 |
| **Queue** 排队跟进 · Ctrl+Enter 或 Cmd+Enter | 另存一条纯文本，稍后开启新回合。每个会话最多 10 条，每条最多 65,536 个 UTF-16 单元。可以编辑、排序、删除或暂停。实际发送时使用当时的会话选项。 |
| **Stop** 停止 | 取消待处理的审批，向在途工作发出停止信号。等结算确认后再发送。已经发生的修改仍要回到工作区核实。 |

纠正从 `pending` 进入 `applied` 或 `expired`。Mico 等当前模型步骤和整批工具结束，包括等候中的审批。它按接收顺序把纠正放入下一次请求，预算检查通过后、实际发出前记录已应用。即使模型刚给出纯文本结论，也可能因收到纠正继续一步。**已应用表示进入了准备好的请求。** 服务商仍可能接收失败，模型也可能没有照做。未用上的纠正随本次尝试过期。

待发消息在被接受前不会进入模型历史。运行中的会话在上一条回复成功后投递队首。编辑期间暂缓投递，取消、失败或重新打开后暂停，点 **Resume queue** 继续。宿主在接受新回合的同一个事务中复核队首 ID 和正文并移除该项。准入失败时，消息还在队列里。

[纠正日志](../src/main/ai/session/journal/steering.ts) · [队列存储](../src/main/ai/session/follow-ups.ts) · [队列投递](../src/renderer/hooks/chat/follow-up-queue.ts)

## 3. 模型究竟能看到什么

[回合上下文构建器](../packages/coding-agent/src/runtime/turn/context.ts)分层准备请求。只要开头的内容保持稳定，服务商就有机会复用这部分缓存。沿着[上下文组装与 MCP 审批图](diagrams/mico-context-assembly.zh-CN.html)可以查看哪些数据留在本地，哪些会发送给模型或服务器。

| 位置 | 具体内容 |
| --- | --- |
| 历史记录之前 | 系统规则，以及标明来源的项目指导、项目参考资料、必要的 MCP 不可用提示和可选技能目录。工具定义随请求发送，每次调用时由执行层检查权限。 |
| 截至本轮请求 | 已固定的检查点（如果有）、尚未覆盖的历史、用户消息和显式调用的技能指令。[重放模块](../src/main/ai/session/journal/replay.ts)用 `turnContextEnd` 标记这段内容的末尾。 |
| 本轮请求末尾 | 相关技能建议、符合条件的交接提醒和对应作用域的记忆索引。它们位于本次尝试的工具交互与纠正之前。重试时，“只看 Windows”仍排在它纠正的结果之后。 |
| 继续执行时 | `Read`、`Edit` 或 `Write` 成功后，可以在下一步的消息末尾附近补充特定目录的指导。预算提醒可以随请求发送，无需存入会话历史。 |

第一步会把记忆计入基础估算，再依次尝试用剩余空间容纳静态技能目录、任务交接和本轮技能建议。本次尝试会沿用这些取舍。[项目根目录指导](../packages/coding-agent/src/workspace/project-guidance.ts)依次查找 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md`，只使用一份文件，最多 64 KiB。首次编辑前就要遵循的规则应放在根目录。编辑完成后才发现的子目录说明无法追溯约束已完成的操作。

### 查找并调用技能

1. [快照](../packages/coding-agent/src/skills/snapshot.ts)在本地读取技能文档。[项目技能](../packages/coding-agent/src/skills/roots.ts)优先于同名用户技能。停用优先项不会自动启用被遮蔽的副本。在 **Settings → Skills** 查看诊断。
2. [技能目录](../packages/coding-agent/src/prompt/agent-instructions.ts)只考虑允许模型调用的技能。放在请求开头的 ID 和描述行合计最多 4 KiB。如果全部条目放不下，就尝试列出全部项目技能，仍放不下则只提示可用数量。未显式调用技能时，Mico 可以从其余候选中建议最多 3 项，条目另有 2 KiB 额度。匹配使用本轮正文开头的 8,192 个 UTF-16 单元，优先精确名称，再按名称和描述的词项重合度排序，支持中文双字匹配。建议本身不授予权限。
3. [`SearchSkills`](../packages/coding-agent/src/tools/skill-tools.ts)分页查找允许模型调用的元数据，每页最多 16 KiB。`LoadSkill` 按 ID 或精确名称读取指令。`ReadSkillResource` 按相对路径实时读取技能目录内的文本资源。两类格式化结果分别最多 256 KiB 和 48 KiB。这些工具不能执行脚本。
4. 用 **$** 选择允许用户调用的技能，直接附上它的指令。需要手动授权的技能仅限本次请求选中的精确 ID。重试复用已接受的指令，开启新回合才会重新加载改动。

### 保存可复用流程

假设 Windows 修复中真正值得复用的是如何复现路径不一致、判断该统一哪种分隔符，以及怎样验证结果。想收到这类建议，可开启 **Settings → Skills → Suggest reusable skills**，并保持 **Workspace · .agents** 来源启用。建议功能默认关闭。

在桌面端的完整工作区工具配置下，`Edit` 或 `Write` 成功后，再通过 `Bash` 成功执行可识别的检查（例如 `pnpm test`），可以触发一次提醒。`pnpm test || true` 这类掩盖退出状态的命令不符合条件。如果保存前再次成功修改文件，这次机会就会失效。提醒会让模型跳过常规操作、已有技能和私密细节。这种判断无法证明检查覆盖了改动。

批准 [`SaveSkill`](../packages/coding-agent/src/tools/save-skill.ts) 前，先检查名称、触发条件和操作步骤。即使启用了 `acceptEdits` 也需要审批。工具检查文本和目标路径后，仅在文件不存在时创建 `.agents/skills/learned-<name>/SKILL.md`。拒绝后不会保存。更新已有技能需要另行审批文件修改。新建技能带有 `disable-model-invocation: true`，请在后续回合手动选择 `$learned-<name>`。

## 4. 为调查选择合适的工具

| 已知条件 | 代理可以怎么做 |
| --- | --- |
| 已知文件或搜索条件 | [`Read`](../packages/coding-agent/src/tools/filesystem/read-tool.ts) 的起始行从 1 开始计数，每页最多 2,000 个完整行或 256 KiB。未指定范围时，大型源码文件可能只返回导入信息和符号提纲，再按行号读取原文。受限制的生成锁文件需要指定 `limit` ≤ 200 或使用 `Grep`。`Glob` 查找路径。独立且支持并发的操作可一起运行。 |
| 下一步路径要从上一步结果获得 | `RunToolProgram` 串联 1–8 个只读操作。中间选取的内容留在执行端，只返回最后一步的选取结果，最多 16 KiB。 |
| 各个问题可以独立回答 | `DelegateResearch` 启动只读子代理。例如，一个定位 CI 配置，另一个追踪路径断言。分派时要分别说清约束。 |
| 文件变了，需要查看当时读到的内容 | `ReadToolResult` 根据会话索引中仍有效的句柄回读。要核实文件现状，重新用 `Read`。 |
| 用户已经授权修复 | `Edit` 先精确匹配文本，失败后尝试保守的模糊匹配，并保留 UTF-8 BOM 与换行符。`Write` 创建或完整替换文件。同一路径的修改按顺序执行。受支持的 JavaScript 和 TypeScript 文件通过语法检查也无法证明行为正确，还应检查差异并通过 `Bash` 运行相关测试。 |

### 依赖上一步结果的读取

假设 `ci/latest.txt` 的第一行是失败日志的相对路径。下面是传给 `RunToolProgram` 的示例参数，路径仅作演示。

```json
{
  "steps": [
    { "tool": "Read", "input": { "file_path": "ci/latest.txt" }, "select": { "take": 1 } },
    { "tool": "Read", "input": { "file_path": { "from_step": 1 } }, "select": { "contains": "AssertionError", "take": 5 } }
  ]
}
```

`from_step` 从 1 开始编号，传递的字符串最多 4,096 个 UTF-16 单元。程序在读文件或申请审批前拒绝引用自身或后续步骤。每一步仍会检查解析后的参数、路径、钩子和权限。筛选先按 `contains` 做字面匹配，再应用 `skip` 和 `take`，最后可用 `count` 计数。对单页筛选只能说明这一页里出现了什么。

### 委派独立调查

需要独立核查时，使用默认的 `isolated` 模式。子代理会收到任务说明和项目指导。`fork` 可以复用父代理已经结算的消息前缀和原有工具定义。前缀不可用、已过期或策略禁止复用时，回退到隔离模式。两种模式在执行时都只允许 `Read`、`Glob` 和 `Grep`。分派时给出已核实的位置，标明哪些是假设，便于子代理复查。

每个子代理都有独立的观察结果索引。报告和各项失败原因按分派顺序返回。若全部失败，整个工具调用标记为失败。取消会传递给各子代理，并等待它们收尾。

| 默认上限 | 适用范围 |
| --- | --- |
| 每次调用 3 个问题，每次父代理执行尝试 6 个子代理 | 宿主可降低上限或禁用委派。 |
| 5 个模型步骤、4 轮读取、8 次读取调用 | 最后一步用于提交报告。 |
| 隔离模式单次请求 32,000 个估算输入 token | `fork` 把继承的前缀计入预算，可使用更大的额度。每条读取结果的历史额度为 4,096 字节。 |
| 每个子代理的序列化流片段累计 512 KiB，每份报告 8,192 个 UTF-16 单元 | 默认到 120 秒时发出取消信号。 |

[工作区工具](../packages/coding-agent/src/tools/workspace-tools.ts) · [读取程序](../packages/coding-agent/src/tools/tool-program.ts) · [子代理循环](../packages/coding-agent/src/tools/delegate-research-tool.ts)

## 5. 授权与外部工具

桌面宿主先记录模型提出的工具调用，再派发任务。[调度器](../packages/coding-agent/src/tools/execution/batch.ts)保存输入快照。如果 [beforeToolCall 钩子](../packages/coding-agent/src/tools/execution/interceptors.ts)改写了参数，调度器会重新判断候选调用能否并行。钩子抛错或超时会阻止调用。[工具注册表](../packages/coding-agent/src/tools/registry.ts)用最终输入准备操作、检查权限，在实际执行前记录启动事件。需要审批时，[ToolApprovals](../src/main/ai/session/approvals.ts)只接受发起窗口的决定。[渲染端队列](../src/renderer/hooks/chat/pending-approvals.ts)独立于消息列表跟踪待审批项。

| 操作 | 执行前应检查什么 |
| --- | --- |
| 本地文件 | [路径策略](../packages/coding-agent/src/tools/path-policy.ts)检查请求路径和解析后的真实路径，审批后再次核对文件目标。`acceptEdits` 可以自动允许普通工作区写入。项目指导、技能目录、钩子、构建配置和 Shell 启动文件仍受保护。宿主可要求敏感读取也经过审批。 |
| 命令 | `Bash` 使用经过环境变量过滤的非登录 Shell。两种模式默认都要审批。检查实际命令和风险提示。宿主可选配自动放行已分类的安全命令、阻止危险命令或启用操作系统隔离。失败后要检查工作区。输出过长时，在 256 KiB 采集额度内保留首尾。 |
| 持久修改 | `RememberMemory`、`ForgetMemory` 和 `SaveSkill` 在两种模式下都需要审批。测试通过、已存偏好或本轮纠正都不能代替写入授权。 |
| 拒绝 | 在同一次尝试内，[权限层](../packages/coding-agent/src/tools/permissions.ts)抑制已拒绝的同名同参数调用再次弹出审批，包括嵌套读取。请求改变后要按[策略](../packages/coding-agent/src/tools/permission-policy.ts)重新判断。 |

### MCP

Mico 允许模型在项目会话中查找你选定的工具。设置时先审核服务器，之后**每次外部调用都需要单独批准**。这份服务器配置由本机安装的 Mico 在各项目间共用。

[上下文组装交互图](diagrams/mico-context-assembly.zh-CN.html) · [接入编程代理](../packages/coding-agent/README.zh-CN.md#接入-mcp-工具)

<details>
<summary>添加并审核服务器</summary>

打开 **Settings → MCP servers → Add server**，填写易于识别的名称并选择连接方式。

| 连接方式 | 填写内容 | 点击 **Discover tools** 后的行为 |
| --- | --- | --- |
| **Streamable HTTP** | 使用 HTTPS 地址。仅 `localhost`、`127.0.0.1` 和 `[::1]` 可使用 HTTP。地址中不能包含凭据、查询参数或片段。 | 访问指定端点，不跟随重定向，也不附带浏览器凭据。 |
| **Local stdio** | 在 **Executable** 填写可执行文件名或绝对路径。在 **Arguments** 中每行填写一个参数。 | 系统确认框会显示程序和参数。点击 **Run program** 后，程序在你的用户主目录启动，使用你的账户权限，不受沙箱保护，启动时即可执行操作。 |

**不要在连接字段中填写密钥。** Mico 将目标地址或程序、参数、所选工具及缓存的工具定义以明文保存在应用数据目录的 `mcp-servers.json` 中。当前不支持 OAuth 或自定义授权头。只连接你信任的服务或程序。

已有配置时可选择 **Import JSON → Preview**。[导入器](../src/renderer/components/settings/mcp/import-servers.tsx)接受包含 1–16 个命名条目的 `mcpServers` 对象，每项填写 `url`，或填写 `command` 和可选的 `args`。请去掉请求头、环境变量和密钥。预览仅在本地进行，点击某一项的 **Review** 打开默认禁用的草稿。

1. 点击 **Discover tools**。核对服务器返回的名称和版本，阅读工具说明。
2. 在 **Allowed tools** 中仅勾选需要的工具，打开 **Enable server** 并点击 **Save server**。也可以将服务器保存为禁用状态。
3. 在已注册的项目中开始新一轮对话。可以问“构建服务有哪些可用工具？”Mico 会在本地搜索已保存的目录，不会启动或连接服务器。

更改目标或重新发现工具会清空草稿中的选择并关闭草稿的启用开关。**保存改动前，原有权限仍然有效。** 如需立即撤销访问，请在列表中关闭服务器开关或移除服务器。移除操作会保留既有会话历史。

</details>

#### 先检查 MCP 工具，再决定是否调用

有可用目录时，代理仅为 MCP 声明 `SearchMcpTools` 和 `CallMcpTool`。搜索匹配工具名、服务器名、顶层参数名和工具描述，工具名完全匹配时优先。目录超过 16 个工具或参数定义合计超过 12 KiB 时，命中多个工具的关键词搜索默认返回最多 5 条摘要。无关键词浏览仍按字节分页。将 `nextOffset` 传入下一页的 `offset`，或指定 `limit`。用 `includeSchema: false` 只取摘要，或用 `serverId`、`exactTool` 和 `includeSchema: true` 获取完整参数定义。

`CallMcpTool` 需要 `serverId`、精确的 `tool` 名称和 `arguments` 对象。弹出审批卡片前，Mico 会核对已保存的配置版本，并按审核过的参数定义校验输入。请检查卡片上的**目标、工具名和具体参数**。自动批准文件编辑的设置不适用于 MCP。

- **Allow once** 仅授权本次请求。Mico 会再次执行本地检查，建立或复用连接，核对服务器身份、版本和所选工具定义，再发送参数。此时本地程序可能再次启动。
- **Deny** 阻止本次调用到达服务器。在本次执行尝试中，相同工具和输入不会再次触发审批。
- **批准后停止或超时**可能导致结果未知。再次操作前请先检查外部系统。保存改动或移除服务器会使旧版本上等待批准的请求失效，但无法撤销已经派发的操作。

请将描述、参数定义和返回结果视为不可信数据。调用参数和返回文本可能保存在会话记录中并发送给所配置的模型。脱敏只覆盖部分常见凭据格式，无法保证清除所有密钥。

客户端优先返回文本，缺少文本时将结构化内容序列化。返回结果可能省略空 JSON 字段或截短过大的内容。判断结果是否完整时，请检查 `isTruncated` 和截短提示。参见[搜索与审批测试](../packages/coding-agent/src/tools/mcp-tools.test.ts)。

<details>
<summary>排查连接问题</summary>

点击 **Refresh server status** 查看已启用服务器的[本地连接状态](../src/main/ai/mcp/servers.ts)。该操作不探测网络，也不重新加载工具定义。

| 状态或现象 | 排查方法 |
| --- | --- |
| **Idle** | 连接池中没有打开的连接。首次批准调用前或空闲连接回收后出现此状态属于正常现象。 |
| **Connecting** / **Session open** | Mico 正在建立连接或已有打开的会话。每次调用仍需单独批准。 |
| **Catalog changed** 或定义不匹配 | 服务器通知工具列表变化，或实时检查发现定义不一致。打开 **Manage tools** 或编辑服务器，点击 **Discover tools**，重新审核并勾选工具，启用并保存，再开始新一轮对话。 |
| 发现失败或工具缺失 | 核对地址或可执行程序、服务可用性及工具支持。不兼容的参数定义会使个别工具被排除。检查工具选择、启用状态和项目注册情况。 |
| 无法保存或启用 | 至少选择一个工具才能启用服务器。已禁用服务器中选定的工具仍占用共享名额。请取消勾选闲置工具或移除服务器。 |
| 无法加载设置 | 修复 `mcp-servers.json` 前先备份，修复后重新打开 Mico。配置无效或过大时 MCP 会停用，普通会话仍然可用。 |

</details>

<details>
<summary>兼容性、容量限制与连接生命周期</summary>

Mico 通过 [Streamable HTTP 和 stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports) 支持 [MCP 发现协议](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)中的工具部分。仅初始发现探测可以回退到基于会话的初始化。当前客户端不开放资源、提示模板、嵌入式 MCP Apps、交互式追问或媒体输出。

| 范围 | 限制 |
| --- | --- |
| [保存的配置](../src/shared/ipc/schemas/mcp.ts) | 最多 16 个服务器，合计选择 32 个工具，总大小不超过 4 MiB。 |
| 每台服务器的发现上限 | 最多返回 64 个工具（含被排除的工具）、16 页，目录最大 256 KiB。 |
| [输入校验](../src/main/ai/mcp/tool-input.ts) | 对象参数定义最大 16 KiB，最多 128 个节点，深度上限为 8。属性名由 1–64 个 ASCII 字母、数字、下划线、句点或连字符组成。不支持正则表达式、引用或组合定义。 |
| [提供给模型的工具](../packages/coding-agent/src/tools/mcp-tools.ts) | 调用参数最大 16 KiB。搜索页与结果封装各自最大 32 KiB。内联文本最大 12 KiB。 |

- 手动发现使用临时连接。已批准的调用按服务器及配置版本排队，逐个执行。等待中的调用可单独取消。发现操作限时 30 秒。连接池中每次尝试在排队结束后单独计时，限时 30 秒。
- [连接](../src/main/ai/mcp/connection.ts)在派发前检查当前工具列表。新版 HTTP 协议仅在 `tools/call` 请求中附带 `Mcp-Name` 和按定义映射的 `Mcp-Param-*` 请求头。复用连接在派发前发生符合重连条件的传输故障时，最多重连一次。Mico 不会自动重放已派发的调用。
- 连接空闲 5 分钟、配置变化、传输失败或工具定义不一致时，Mico 会回收连接。对于有会话状态的 HTTP 连接，Mico 尝试通过 `DELETE` 结束会话，单独限时 3 秒。应用退出时最多等待 5 秒让连接关闭。参见[服务器生命周期测试](../src/main/ai/mcp/servers.test.ts)。

</details>

## 6. 输入越来越长时会发生什么

[估算器](../packages/coding-agent/src/context/context-estimator.ts)统计消息和工具定义。每 4 个 ASCII 码点约为 1 个 token，每个非 ASCII 码点约为 1 个 token，每个字段向上取整。服务商的实际限制和计费用量可能不同。

**确定可用空间。** 已知[模型窗口](../packages/coding-agent/src/contracts/context-budget.ts)时，桌面端直接按该窗口计算，仅在未知时回退到 48,000 个估算输入 token。优先预留配置的最大输出量，留空时则预留窗口的四分之一并向上取整，最多 16,384。例如窗口为 8,192 且未配置输出时，输入可用 **6,144**。宿主明确设置的上限可以进一步降低预算。

**新回合开始前**，[准入流程](../packages/coding-agent/src/runtime/compaction/automatic.ts)检查必要输入。上次实际报告的用量扣除已回收空间后，仍可能触发提前压缩。如果本次估算已经超限，Mico 可以对可安全覆盖的新历史做一次摘要，再重新估算。仍然放不下时，会在记录本轮用户消息前拒绝请求。自动压缩连续失败三次后暂停，仍可手动压缩。

**回合执行期间**，[请求投影](../packages/coding-agent/src/context/provider-input.ts)只修改本次发给模型的副本。

1. 按工具各自的历史额度处理（默认 64 KiB），符合条件的观察结果首次进入上下文时最多 32 KiB。超过 512 字节的重复本地结果可以共用句柄，后续副本缩为最多 128 字节的预览。后续步骤复用缓存时，已缩短的结果沿用较低上限。缓存空闲过久也可能触发旧结果缩短。
2. 超预算时先成批缩短较早的观察结果，目标是降到预算的约 75%。仍有必要时，再按时间顺序缩短其他结果。搜索页保留完整条目，移除失效的偏移量。搜索页不完整时应缩小范围。子代理的失败原因仍与任务对应。修改已经引用的历史可能使 OpenAI Responses 的续接 ID 失效。
3. 仍然超预算时，可把已经成功结算且调用和结果匹配的 `Write` 或 `Edit` 参数换成路径和不可执行的 `archivedArguments` 引用。随后重算请求，让近期证据用上腾出的空间。日志保留原始参数和结果。
4. 如果必要输入仍超预算，发送前停止。已经结算的部分回复可以按停止状态保存，随后参与压缩。先核对已完成的操作，再用 `/compact` 压缩后继续。服务商报告上下文溢出时，普通请求不会自动重发。

### 回读当时的原始结果

预览中出现 `ReadToolResult handle=…` 时，模型可使用以下参数。实际调用时应把示例句柄换成预览中给出的 24 位十六进制字符。

```json
{ "handle": "0123456789abcdef01234567", "find": "AssertionError", "limit": 512 }
```

`find` 从 `offset` 处开始按字面查找。偏移从 0 开始，单位是 UTF-16 单元。`limit` 范围为 2–4,096，默认 4,096。连续翻页时，把返回的 `nextOffset` 作为下次偏移并去掉 `find`，直到 `nextOffset` 返回 null。即使当前页因预算缩短，下一页也从最后一个完整字符之后开始。

[内存索引](../packages/coding-agent/src/context/observations.ts)覆盖符合条件的 `Read`、`Glob`、`Grep`、`Bash`、`RunToolProgram` 成功结果和已归档的文件修改参数。它无法恢复工具采集时就丢弃的字节，也不包含子代理内部读取、记忆搜索或 MCP 响应。压缩后，会话可保留最多 16 个被引用的句柄。原始记录离开重放范围或内存状态丢失时，句柄可能失效。[回读一页](../packages/coding-agent/src/tools/read-tool-result.ts)不会再次执行原操作。

## 7. 检查点能保留什么

会话空闲时可使用 `/compact`。桌面[压缩器](../packages/coding-agent/src/runtime/compaction/compactor.ts)处理手动和自动压缩，与[工作区 Harness](../packages/coding-agent/src/harness/compaction.ts)共用[摘要生成器](../packages/coding-agent/src/context/compaction/summarizer.ts)。两个调用方各自运行已配置的 `onBeforeCompact` 和 `onAfterCompact` 钩子。桌面检查点改变后续请求的重放起点，保留原始对话和日志。

![只追加 SessionTree、JsonlSessionStore 与安全切点压缩](diagrams/harness/04-session-tree-compaction.zh-CN.svg)

*工作区 Harness 使用会话树。桌面端为 SQLite 中已完成的历史记录检查点。两条路径都会保持重放边界两侧的工具调用与结果配对。*

1. **选择覆盖范围。** 从最新检查点开始，找出可以安全纳入摘要的连续已完成历史。没有新的覆盖内容就跳过生成。如果还有更早的未覆盖历史，且最近一个完整回合不超过 8,000 个估算 token，桌面端可以将该回合原样保留在摘要之外。自动准入还会为最大摘要、上下文、工具和待发送请求预留空间。
2. **保护约束。** [提取器](../packages/coding-agent/src/context/compaction/cut-point.ts)识别部分硬性要求和显式纠正，例如 `更正：只调查 Windows。`。它会忽略围栏代码、工具结果和带来源的指导。已有约束块从检查点重放内容中读取。提取时优先保留较新的内容，最多 12 项，每项最多 240 个字符，合计预算为 1,600 个字符。若提取后的整个约束块超过摘要上限，压缩会在调用模型前停止。关键要求若有歧义，建议再次明确。
3. **规划请求。** 可复用的前缀可包含系统提示、项目上下文和带 `toolChoice: 'none'` 的工具定义，默认上限为 128,000 个估算输入 token 和 1 MiB。该路径不可用、被拒绝、发生溢出或需要使用扩展自定义指令时，改用[按序排列的 JSONL 分批](../packages/coding-agent/src/context/compaction/summary-input.ts)，省略推理内容。每批初始预算为 32,000 个估算输入 token，源材料最多 8 MiB。两条路径都受模型输入额度约束。大型记录可按 UTF-16 偏移量跨批次拆分。
4. **限制重试和输出。** 批次遇到可识别的上下文溢出时，将可用证据空间减半，从原位置重试，整次操作最多缩小重试四次。两条路径合计最多请求 64 次。摘要默认上限为 20,000 个字符。运行时依次为约束、文件操作、已核实的失败尝试和观察结果句柄预留空间，再放入模型生成的正文。部分细节可能丢失。
5. **一次提交。** 中间摘要只保存在内存中。桌面端复核源材料和执行配置，[检查点日志](../src/main/ai/session/journal/checkpoints.ts)核验覆盖范围与来源摘要值。失败或取消时保留原检查点。重放时清除可能带回已覆盖历史的续接 ID，同时保留符合条件的签名推理数据。以后重试旧回合时仍使用原检查点。

## 8. 记忆、任务进度与日志

在 CI 案例里，「Windows 的路径断言失败」适合写进本会话的任务交接。「本项目以后都用这条命令构建 Windows 版本」可以经审批存为项目记忆。命令当时实际返回的结果则由日志保存。

| 记录 | 适用范围与更新方式 |
| --- | --- |
| 工具日志 | [执行事实](../src/main/ai/session/journal/tool-journal.ts)属于对应的执行尝试。缩短模型输入不会改写这些记录。 |
| 任务交接 | `RecordTaskProgress` 替换本会话的 `goal`、`completed`、`next` 和 `blockers`。它为引用的工作区文件记录指纹，超过 1 MiB 的文件改用大小与修改时间。压缩后仍可通过 `ReadTaskProgress` 获取最近一次成功保存的快照。文件证据变化时，读取结果或提醒中可能出现警告。其他会话各有自己的交接。 |
| 持久记忆 | 用户作用域跨项目共享。项目作用域绑定已登记的项目 ID，改名后仍有效。桌面端在工作区外的应用数据目录中按作用域分别存储。 |
| 检查点 | 模型摘要覆盖某个会话中截至指定位置的历史，可能遗漏细节。它不能自行保存偏好或批准命令。 |

[自动提醒](../src/main/ai/session/sqlite-session-store.ts)要求交接中仍有待办或阻塞项、本轮固定的检查点已覆盖这份交接，且请求还有空间。之后生效的用户纠正会让旧提醒失效，直到重新记录进度。尚在等待或已经过期的纠正不会废弃已保存的交接。回放中已成功读取或更新进度时也会省略提醒。仍可在 **Handoff** 或手动读取结果中查看历史交接。

### 保存的知识如何进入请求

* **预览。** 在 **Settings → Memory** 中输入请求预览结果，或调整自动召回、是否包含项目记忆以及主题上限（0–3）。关闭自动召回后仍可显式搜索。
* **筛选。** [索引](../src/main/ai/memory/recall.ts)在 4,096 个 UTF-16 单元内兼取长请求的首尾。它使用词法 BM25、标识符拆分、英语词形和中文双字组合，对主题键名和摘要排序。单个有辨识度的词项也可入选。先用项目记录遮蔽同键的共享记录，再排除已拒绝的条目，避免拒绝项目覆盖项后意外恢复共享规则。完全重复的条目可以合并展示，明确点名的键仍保留候选资格。
* **装入请求。** 点名主题、偏好、其他相关主题依次共享 8 KiB。每行 JSON 保留作用域、键名、版本、摘要、类别，以及可用的项目、来源类型和验证信息。完整正文、时间戳、证据哈希和来源会话 ID 不进入该索引。[证据检查](../src/main/ai/memory/evidence.ts)可将文件或符号发生变化的记忆标为过期。`Edit` 成功后还可返回最多两条路径相关提示，每个路径在当前活动会话中只提示一次。这里的已拒绝示例会明确标注为反例。
* **查阅。** `SearchMemory` 在一个或两个可用作用域中检索完整记录，包括已拒绝的记录。精确键名优先，匹配信号弱时可返回 `abstained` 和 `unmatchedTerms`。默认 10 条，最多 20 条，结果限 16 KiB。采纳已存结论前先核对当前文件。
* **更新或遗忘。** 先搜索，更正时沿用原作用域和键名。新建键使用 `expectedRevision` 0，更新或删除使用当前版本。冲突时重新查阅并审核。审批只对所提交的操作生效。[写入检查](../src/main/ai/memory/safety.ts)会拒绝可识别的密钥、隐藏控制字符和部分试图覆盖指令的内容。当前不会在后台自动提取记忆。
* **以回执为准。** 第一步准备请求时就会固定本次尝试的记忆引用。更新或删除后，旧摘要可能仍然可见，以新回执为准。需要更新后的正文时重新搜索。后续回合按新状态召回。遗忘不会删除既有会话历史。

[记忆存储](../src/main/ai/memory/memories.ts)每个作用域最多保存 200 条活动记录和 1,000 个删除标记，合计不超过 2 MiB，单条正文最多 4 KiB。保留的删除标记可拦截过期写入。恢复已删除的键需要用户明确要求、标记版本和重新审批。若要恢复原封不动的已遗忘结论，还需标记为已验证。遗忘不存在的键不会创建删除标记。

[记忆契约](../packages/coding-agent/src/memory/schema.ts) · [版本过滤](../packages/coding-agent/src/memory/reference.ts) · [进度工具](../packages/coding-agent/src/tools/task-progress-tool.ts)

## 9. 流式显示、重试与恢复

[显示组装器](../packages/coding-agent/src/presentation/display.ts)会把工具调用或已生效纠正前后的正文分开，即使服务商复用了相同的流片段 ID。渲染进程合并相邻正文，最多等待 16 ms 或积累 4,096 个 UTF-16 单元。切换到不同内容块或正常结束前，会先发出已有正文。[消息列表](../src/renderer/components/chat/conversation/chat-message-list.tsx)通过[会话记录](../src/renderer/hooks/chat/conversation-transcript.ts)订阅消息，按 50 ms 节流更新。[活动状态](../src/renderer/hooks/chat/use-chat-activity.ts)独立跟踪正在进行的回复和压缩任务。用户在本地停止时，尚未发出的显示片段可能丢弃，持久快照由宿主负责。

| 遇到的情况 | Mico 如何处理 |
| --- | --- |
| 收到第一个流片段前，服务商出现可恢复的临时错误 | 在共享额度内[重试同一个已准备好的步骤](../packages/agent-core/src/loop/model-step-retry.ts)，默认整次执行尝试最多重试 4 次，保留先前工具结算结果。流内 `overloaded_error` 归类为可重试的 `rate_limit`，而 HTTP 429 计费/配额耗尽归类为不可重试错误；同时通过 `Retry-After` 上限守卫（`maxRetryAfterMs`）拒绝过长或无界等待。已开始接收片段的步骤失败后不会自动重试。 |
| 服务商报告达到输出长度上限 | 没有工具调用时允许续写一次。再次触及上限时，本次尝试报错结束。被截断的工具调用不会执行，而会收到错误结果供模型精简参数后重试。 |
| 本次尝试触及配置的 `maxSteps` 步数上限 | 在发起下一步模型请求前抛出 `StepLimitError` 终止（`CodingAgent` 中映射为 `step_limit` 失败码）。 |
| 相同批次连续失败或多次调用交替失败 | [循环保护](../packages/agent-core/src/loop/repeated-tool-failures.ts)跟踪连续失败的相同批次，以及最近 20 条失败记录中的重复调用。达到 3 次时提醒，达到 5 次时禁用工具并要求总结。成功后可以清除对应目标的失败记录。即使工具执行已被禁止，模型仍可能看到为缓存复用而保留的工具定义。 |
| 连续三轮都只有一次操作，且都成功修改同一路径 | 工具可用且空间足够时，提醒模型检查差异并验证行为。提醒本身无法证明验证通过。 |
| 准备阶段卡住，或用户取消 | 取消可以结束对只读准备工作的等待，底层查询可能稍后才结束。已启动的工具仍要收尾。只有开始记录却没有已知结果时，先检查工作区。恢复流程会阻止不安全的重试。 |
| 应用重启 | [启动流程](../src/main/main.ts)在注册 IPC 处理器前标记中断的运行。[重放模块](../src/main/ai/session/journal/replay.ts)恢复已记录的正文、工具交互和生效的纠正。尚未启动的调用会收到错误结果。已启动但结果未知的调用会[阻止相关工作的重试和压缩](../src/main/ai/session/runs.ts)。发起新请求前，先核查本地和外部影响。队列需要手动恢复。 |

## 10. 如何检查一次运行

打开 **Runs** 查看状态、耗时、模型步骤、工具结果、纠正、检查点和可用的用量数据。用量缺失表示未知。[诊断快照](../src/main/ai/session/diagnostics.ts)不包含提示词、参数和结果正文。详情采样覆盖最近 10 次尝试，每次最多取最近 128 个模型或工具事件，跳过载荷超过 8 KiB 的记录。拒绝次数包含被抑制的重复请求。这里的重复失败按工具名称统计，执行循环的失败保护则同时跟踪批次和单个请求。

输入估算展示最近一次通过准入的请求。[测量事件](../packages/coding-agent/src/contracts/context-measurement.ts)还可报告 `shortenedToolResults` 和 `archivedToolInputs`。[分类估算](../packages/coding-agent/src/context/context-estimator.ts)分别统计系统和工具、工作区指导、技能与 MCP 元数据、召回记忆、会话正文、工具观察结果及推理内容。如果下一步在发送前被拒绝，界面可能仍显示上一步的估算值。重试前先看错误和已完成的操作。

回到 Windows 案例，应该逐一检查失败的断言、审批结果、纠正在历史中的位置，以及保存的交接。运行状态显示完成，仍需核实诊断是否正确。详见[可复现检查与开放问题](harness-evaluation.zh-CN.md)及[架构契约](design.md#main-ai-modules)。
