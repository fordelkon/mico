# Mico 如何执行一次编程会话

[English](agent-harness.md) · [渐进架构设计](harness-architecture.zh-CN.md) · [交互式架构浏览器](diagrams/harness-explorer.html) · [评测与资料来源](harness-evaluation.zh-CN.md) · [宿主接入指南](../packages/coding-agent/README.zh-CN.md)

你让 Mico「查一下 CI 为什么失败，先别改文件」。它读日志时，你得知 Linux 已经修好。要让它接下来只查 Windows，选 **Steer**。要等调查结束后再让它补回归测试，选 **Queue**。如果已有一笔写入正在等你审批，还要单独点 **Deny** 拒绝。

这些操作由编程代理的 Harness 协调。它负责准备模型请求、执行工具、记录结果，并在中断后恢复工作。理解它的关键是分清**界面正在显示什么、宿主已经保存什么、模型下一步能看到什么**。命令还没结束，界面就可以显示输出；工具返回的完整结果已经入库，模型却可能只收到一段预览和回读原文的入口。

快速跳转至[纠正与排队](#2-回复进行中如何改变方向) · [工具与子代理](#4-为调查选择合适的工具) · [输入预算](#6-输入越来越长时会发生什么) · [检查点](#7-检查点能保留什么) · [记忆与交接](#8-记忆任务进度与日志) · [中断恢复](#9-流式显示重试与恢复)

## 1. 从一条消息到一次模型请求

一个会话包含多个用户回合。重试会让同一回合产生多次执行尝试。每次尝试又可以分成多个模型步骤，步骤之间可以执行工具。

![Turn 生命周期、失败关闭安全闸门与工具批处理](diagrams/harness/02-execution-workflow.zh-CN.svg)

*端到端回合执行流程：准入与循环防护（阶段 1）、失败关闭扩展与权限闸门（阶段 2，详见[第 5 节](#5-授权与外部工具)）、受控执行与实时日志结算（阶段 3）以及转向与追问收尾（阶段 4）。打开[交互式架构浏览器](diagrams/harness-explorer.html)可定位节点源码与不变量。*

1. [输入框](../src/renderer/src/components/chat/composer/draft/composer-drafts.ts)还原长粘贴的正文。[传输层](../src/renderer/src/services/ai-transport/electron-chat-transport.ts)先订阅事件，再启动请求，按请求 ID 筛选返回内容。渲染进程只提交当前消息和选项，宿主从存储里重建历史。
2. [CodingAgent](../packages/coding-agent/src/runtime/coding-agent.ts)协调活动请求与摘要任务。[TurnExecutor](../packages/coding-agent/src/runtime/turn/executor.ts)管理回复生命周期，委托[回合准入](../packages/coding-agent/src/runtime/turn/admission.ts)解析模型能力和思考等级、捕获工作区上下文并检查待发送的请求。同一会话同时只能有一条活动回复，其他会话可以独立运行。
3. [桌面宿主](../src/main/ai/conversation/runtime.ts)在 SQLite 中接受新回合，固定本轮执行配置和检查点。准备期间用户切换了默认模型，后续新回合尊重这次选择。重试沿用原配置和原检查点。如果模型或端点配置已变，恢复可能被阻止。
4. [模型循环](../packages/agent-core/src/loop/model-loop.ts)通过[服务商适配器](../packages/ai-providers/README.zh-CN.md)发送请求——适配器暴露只读 `provider`、`modelId` 与 `isAdaptiveThinking` 元数据（为助手消息记录来源归属），先经 `transformMessages` 规整跨服务商历史（含哈希化 `clampPromptCacheKey` 与孤立 `tool-result` 清理）并附加 Prompt Caching 提示（`cacheRetention` / `sessionId`）——再接收流式输出、收集完整工具调用，通过 `ExecutionJournal.recordContinuationPrompt` 持久化扩展注入的非终止续接提示，等工具结算后发起下一步。[标题生成](../packages/coding-agent/src/runtime/title-generator.ts)使用独立请求为新会话命名，失败不影响正文回复。

## 2. 回复进行中如何改变方向

| 操作 | 何时生效，如何保存 |
| --- | --- |
| 继续输入 | 文字留在草稿里。切换会话后，原会话仍可继续运行。 |
| **Steer** 本轮纠正 | 把纯文本补充交给当前尝试。每次尝试最多 32 条，每条去掉首尾空白后最多 8,192 个 UTF-16 单元。窗口、会话、请求和客户端更新 ID 共同标识这次提交。确认同一段内容时复用该 ID。 |
| **Queue** 排队跟进 · Ctrl+Enter 或 Cmd+Enter | 另存一条纯文本，稍后开启新回合。每个会话最多 10 条，每条最多 65,536 个 UTF-16 单元。可以编辑、排序、删除或暂停。实际发送时使用当时的会话选项。 |
| **Stop** 停止 | 取消待处理的审批，向在途工作发出停止信号。等结算确认后再发送。已经发生的修改仍要回到工作区核实。 |

纠正从 `pending` 进入 `applied` 或 `expired`。Mico 等当前模型步骤和整批工具结束，包括等候中的审批。它按接收顺序把纠正放入下一次请求，预算检查通过后、实际发出前记录已应用。即使模型刚给出纯文本结论，也可能因收到纠正继续一步。**已应用表示进入了准备好的请求。** 服务商仍可能接收失败，模型也可能没有照做。未用上的纠正随本次尝试过期。

待发消息在被接受前不会进入模型历史。运行中的会话在上一条回复成功后投递队首。编辑期间暂缓投递，取消、失败或重新打开后暂停，点 **Resume queue** 继续。宿主在接受新回合的同一个事务中复核队首 ID 和正文并移除该项。准入失败时，消息还在队列里。

[纠正日志](../src/main/ai/conversation/journal/steering.ts) · [队列存储](../src/main/ai/conversation/session-follow-ups.ts) · [队列投递](../src/renderer/src/hooks/chat/follow-up-queue.ts)

## 3. 模型究竟能看到什么

[上下文组装器](../packages/coding-agent/src/runtime/turn/context.ts)为每种来源规定保留时间与缓存友好位置。静态 Ring-1 工作区上下文（`AGENTS.md`、第 1 步准入后的可选 `SkillCatalog` 以及 MCP 不可用提示）在跨回合请求中始终锚定在 `System` 之后、`User1` 之前，确保第 1 回合的完整前缀在第 2 回合及以后逐字节保持不变。[回放层](../src/main/ai/conversation/journal/replay.ts)用 `turnContextEnd` 标记原始请求和已接受上下文的结束位置；每轮交接提醒与第 1 步锁存的记忆引用放在此处，排在回放的工具交互和纠正之前。这样，即使用户重试，「只看 Windows」也仍排在它所纠正的结果之后。

| 来源 | 如何进入请求 |
| --- | --- |
| 系统规则和工具 | Mico 提供工作规则和当前可用的工具定义。工具权限由执行层检查。 |
| 历史记录 | 固定的摘要、尚未覆盖的历史、本轮用户消息和已接受的技能指令组成持久部分。模型可以看到比界面展示更多的细节。 |
| 项目指导 | 按 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md` 的顺序在工作区根目录查找，只使用一份文件，最多 64 KiB，并标明项目来源。文件无效或路径越界时给出诊断。 |
| 技能 | 快照中的项目技能优先于同名用户技能。描述和诊断按不可信参考资料处理。空间紧张时可省略内联目录。用 `$` 显式调用时，按允许用户调用的精确 ID 加载一次，重试复用已接受的指令。 |
| 记忆和交接 | 宿主可以提供当前作用域内的记忆索引。满足条件的交接提醒优先于可选技能目录使用剩余空间。二者都不能授予权限。 |

`SearchSkills` 分页返回允许模型自动调用的技能元数据，每页最多 16 KiB。`LoadSkill` 加载指令，`ReadSkillResource` 按相对路径读取技能目录内的文本资源。带格式的文档和资源上限分别为 256 KiB 和 48 KiB。禁止模型自动调用的技能需要本次请求对其精确 ID 的显式授权。技能工具不能执行附带的脚本。

[项目指导](../packages/coding-agent/src/workspace/project-guidance.ts) · [技能根目录](../packages/coding-agent/src/skills/roots.ts) · [技能快照](../packages/coding-agent/src/skills/snapshot.ts) · [技能工具](../packages/coding-agent/src/tools/skill-tools.ts)

## 4. 为调查选择合适的工具

| 已知条件 | 代理可以怎么做 |
| --- | --- |
| 已知文件或搜索条件 | `Read` 从第 1 行开始计数，每页最多 2,000 个完整行或 256 KiB 的 UTF-8 正文。单行超过字节上限时需要跳过该行。`Glob` 查路径，`Grep` 查内容。相互独立且支持并发的操作可以一起运行。 |
| 下一步路径要从上一步结果获得 | `RunToolProgram` 串联 1–8 个只读操作。中间选取的内容留在执行端，只返回最后一步的选取结果，最多 16 KiB。 |
| 各个问题可以独立回答 | `DelegateResearch` 启动只读子代理。例如，一个定位 CI 配置，另一个追踪路径断言。分派时要分别说清约束。 |
| 文件变了，需要查看当时读到的内容 | `ReadToolResult` 从本次尝试的索引里取回一页。要核实文件现状，重新用 `Read`。 |
| 用户已经授权修复 | `Edit` 优先精确匹配并在失败时执行保守模糊回退，保留 UTF-8 BOM 与原有换行符，在结构化 `details` 中产出窗口化统一 diff，且同一路径的写入经规范化 `withFileMutationQueue` 串行化。`Edit` 与 `Write` 均会对 `.js`/`.mjs`/`.cjs` 与 `.ts`/`.mts`/`.cts` 文件执行零依赖 Node 22 语法检查（`stripTypeScriptTypes` + `node --check`）。`Write` 创建或完整替换文件，`Bash` 在经 `scrubbedParentEnv` 净化的非登录 `-c` Shell 中按宿主的审批与可选系统沙箱策略运行命令。完成后还要检查实际改动和测试结果。 |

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

各子代理使用选定的模型服务，分别接收任务说明和项目指导。它们继承父回合的 `cacheRetention`（默认为 `'short'`），在同一批委派内共享缓存键前缀（`research-<toolCallId>`），各自维护独立的 `TurnObservations` 索引，并将预算提醒持久化追加进子代理历史以保持 KV 前缀稳定；工具仅开放 `Read`、`Glob` 和 `Grep`（最后一步综合报告保持工具声明不变并附加可协商的 `toolChoice: 'none'` 以保留前缀缓存）。父代理按分派顺序收到报告，部分失败时能看到每项失败原因。全部失败时，整个工具调用标记为失败。取消会传递给各子代理，父代理等待它们收尾。

| 预算项 | 上限 |
| --- | --- |
| 分派规模 | 每次调用最多 3 个问题，每次父代理执行尝试最多启动 6 个子代理 |
| 模型和工具 | 每个子代理最多 5 个模型步骤，其中最多 4 轮可以读取，合计最多 8 次调用。最后一步用于提交报告。 |
| 输入 | 每个子代理的单次请求最多 32,000 个估算 token，每条读取结果的历史额度为 4,096 字节。接近上限时会提醒剩余读取次数。 |
| 输出与时间 | 每个子代理的序列化流片段累计最多 512 KiB，每份报告最多 8,192 个 UTF-16 单元。到 120 秒时发出取消信号。 |

[工作区工具](../packages/coding-agent/src/tools/workspace-tools.ts) · [读取程序](../packages/coding-agent/src/tools/tool-program.ts) · [子代理循环](../packages/coding-agent/src/tools/delegate-research-tool.ts)

## 5. 授权与外部工具

Mico 在派发前记录模型提出的调用意图。如[第 1 节执行流程图](#1-从一条消息到一次模型请求)阶段 2–3（及[交互式架构浏览器](diagrams/harness-explorer.html)）所示，[工具注册表](../packages/coding-agent/src/tools/registry.ts)严格按失败关闭顺序执行：校验参数、在协作式 `hookTimeoutMs` 约束下运行统一的 `ToolInterceptors` `beforeToolCall` 钩子（抛错或超时即阻断）、在改写入参后重新评估 `isConcurrencySafe`、解析规范路径、取得审批并在执行前复核目标。实际执行前记录开始，得到已知结果后逐工具实时记录结算再展示。并行操作可以按不同顺序结束，下一次模型请求仍按提交顺序配对调用和结果。

* **本地文件。** [路径策略](../packages/coding-agent/src/tools/path-policy.ts)同时检查请求路径和解析后的真实路径（执行 NFKC、尾点与 Windows NTFS ADS 后缀归一化），审批后再次核对目标。`acceptEdits` 可以自动允许普通工作区文件修改。项目指导文件（`AGENTS.md`、`CLAUDE.md`）、间接执行钩子/配置目录（`.git`、`.husky`、`.github`、`.mico`、`.claude`、`.vscode`、`.cursor`、`.codex`、`.pi`、`.agents`、`.gemini`、`.devcontainer`、`.idea`、`.direnv`）、构建/包管理与 Shell 启动配置（`package.json`、`Makefile`、`pyproject.toml`、`Cargo.toml`、`.cargo/config.toml`、`pnpm-workspace.yaml`、`.npmrc`、`.yarnrc*`、`.gitmodules`、`.env`、`.envrc`、`.pre-commit-config.yaml` 及各类 Shell 启动脚本）以及已登记的项目技能目录仍需审批。可选的 `protectSensitiveReads` 还可对敏感凭据文件（`.env*`、`.npmrc`、`.yarnrc*`、`.netrc`、`.pypirc`）的读取启用审批门禁。钩子可以拒绝操作或要求审批。
* **命令。** `Bash` 使用经 `scrubbedParentEnv` 净化的非登录 `-c` Shell（剥离令牌、密钥、云/CI 环境变量与 `ELECTRON_RUN_AS_NODE`），默认在两种权限模式下都需要审批，并通过加固版 `classifyBashCommandIntent` 为管道直连解释器、base64/eval 混淆执行、环境变量二进制劫持（`GIT_SSH_COMMAND=`、`GIT_EXTERNAL_DIFF=`、`LD_PRELOAD=`、`NODE_OPTIONS=`）及破坏性 Git/文件系统操作提供确定性 `riskNotice` 风险提示——同时支持可选的 `autoAllowSafeCommands`（自动放行严格校验的 `read_only`/`workspace_verify` 命令）与 `blockDangerousCommands`（即便配置自动放行回调也硬阻断 `dangerous` 命令）。`createLocalBashOperations` 支持跨平台操作系统级写隔离（`sandbox: 'seatbelt' | 'bwrap' | 'auto'`，支持 `failClosed`、`deniedReadPaths` 以及沙箱运行器故障与权限拒绝的区分分类）。在 Unix 平台上，命令运行于独立进程组，取消或超时时会终止整个进程组，且 `waitForChildProcess` 采用 100 ms 动态退出后管道空闲宽限（`postExitPipeIdleMs`），避免遗留后台子进程占用管道导致已完成命令卡死。即使某个简单命令可以和读取并行运行，也不会获得额外权限。输出过长时，工具在 256 KiB 的采集额度内保留首尾。命令失败也可能已经产生部分影响。
* **MCP。** 项目回合使用已启用工具的本地快照。`SearchMcpTools` 优先返回名称精确匹配的工具，每页最多 32 KiB，保留完整参数定义。`CallMcpTool` 需要服务器 ID、精确工具名、最多 16 KiB 的参数对象和单独审批。宿主通过版本绑定、单服互斥串行化的热连接池复用有状态连接（空闲 5 分钟自动回收、支持 `AbortSignal` 取消的排队队列、调用前过期传输错误自动重连 1 次、每次调用后清理临时请求头、`notifications/tools/list_changed` 实时目录失效标记、3 秒有界 `terminateSession()` 与 5 秒异步关停排空），且每次调用前仍会借助缓存化 Ajv 校验器与 `isMcpInputSchemaDeclarable()` 属性名守卫复核服务器与实时目录定义。返回的结果包最多 32 KiB，服务端文本按不可信数据处理。详见 [MCP 配置](mcp.md)。
* **拒绝。** [权限层](../packages/coding-agent/src/tools/permissions.ts)在同一次尝试内抑制已拒绝的同名同参数调用再次弹出审批，包括嵌套读取。用户纠正、已保存记忆和摘要都不能代替审批。

## 6. 输入越来越长时会发生什么

[估算器](../packages/coding-agent/src/context/context-estimator.ts)统计准备好的消息和已启用的工具定义。`unicode-heuristic-v1` 对每个文本字段按 4 个 ASCII 码点约 1 个 token、每个非 ASCII 码点约 1 个 token 合计后向上取整。应用默认预算为 **48,000 个估算 token**。服务商协议开销、隐藏状态和实际计费可能与估算值有差异。

**新回合开始前**，[准入流程](../packages/coding-agent/src/runtime/compaction/automatic.ts)测量必要输入。如果超预算且有可以安全压缩的新历史，Mico 最多自动生成一次检查点，然后重新估算。如果仍然超限，宿主可以在记录本轮用户消息前拒绝请求。

**回合执行期间**，[请求投影](../packages/coding-agent/src/context/provider-input.ts)只修改本次发给模型的副本。

1. 按工具各自的历史额度处理（默认每条 64 KiB），并对符合条件的观察工具在首次入队时按 32 KiB 定型，使已进入缓存前缀的消息在后续步骤保持不可变——且在确定性入队截断时保留 OpenAI Responses `previous_response_id`（仅在回溯改写或驱逐时才失效）。超过 512 字节且内容相同的本地结果共用句柄：首次出现的副本保持原样不回溯修改，后续重复副本压缩为最多 128 字节预览。会话级 `TurnObservations` 与 `lastStepAtMs` 跨回合持续保存，以触发跨回合空闲 TTL 缓存清理；每当空闲清理或锯齿驱逐缩短某条观察时，`TurnObservations.latchBudget` 以确定性 `${toolCallId}:${contentHash}` 标识（可穿越 `structuredClone` 与重放）单调锁存该上限，防止后续热步反向膨胀旧预览并击穿刚建立的缓存前缀。
2. 当估算输入超过应用预算时，先通过高水位锯齿批处理一次性将较早的非最新批次观察折叠至约 75% 预算水位（以单次重置换取后续多步连续命中），若仍超预算再按时间顺序二分缩减剩余观察。搜索结果保留完整条目，标明省略并移除不再准确的分页偏移。搜索页因预算截断时，应缩小搜索范围。研究任务及其失败原因与报告保持对应。错误、操作回执和已加载的技能指令沿用各自的常规额度。
3. 仍然超预算时，可把已经成功结算且调用和结果匹配的 `Write` 或 `Edit` 参数换成路径和不可执行的 `archivedArguments` 引用。随后重算请求，让近期证据用上腾出的空间。日志保留原始参数和结果。
4. 如果必要输入仍超预算，发送前停止。已经结算的部分回复可以按停止状态保存，随后参与压缩。先核对已完成的操作，再用 `/compact` 压缩后继续。服务商报告上下文溢出时，普通请求不会自动重发。

### 回读当时的原始结果

预览中出现 `ReadToolResult handle=…` 时，模型可使用以下参数。实际调用时应把示例句柄换成预览中给出的 24 位十六进制字符。

```json
{ "handle": "0123456789abcdef01234567", "find": "AssertionError", "limit": 512 }
```

`find` 从 `offset` 处开始按字面查找。偏移从 0 开始，单位是 UTF-16 单元。`limit` 范围为 2–4,096，默认 4,096。连续翻页时，把返回的 `nextOffset` 作为下次偏移并去掉 `find`，直到 `nextOffset` 返回 null。即使当前页因预算缩短，下一页也从最后一个完整字符之后开始。

[内存索引](../packages/coding-agent/src/context/observations.ts)覆盖符合条件的 `Read`、`Glob`、`Grep`、`Bash`、`RunToolProgram` 成功结果和已归档的文件修改参数。它无法恢复工具采集时就丢弃的字节，也不包含子代理内部读取、记忆搜索或 MCP 响应。原始记录离开回放范围后，句柄可能失效。[回读一页](../packages/coding-agent/src/tools/read-tool-result.ts)不会再次执行原操作。

## 7. 检查点能保留什么

会话空闲时可用 `/compact`。手动压缩和自动压缩共用一个[压缩器](../packages/coding-agent/src/runtime/compaction/compactor.ts)及其底层的[共享摘要器](../packages/coding-agent/src/context/compaction/summarizer.ts)（同时驱动 L3 `createWorkspaceHarness`，并在配置扩展时执行 `onBeforeCompact`/`onAfterCompact` 钩子）。检查点改变后续请求从哪里开始回放，原对话和事件日志仍然保留。

![只追加 SessionTree、JsonlSessionStore 与安全切点压缩](diagrams/harness/04-session-tree-compaction.zh-CN.svg)

*L3 `createWorkspaceHarness` 采用的只追加树状分支与工具配对安全切点压缩（`findSafeCutPoint` 与跨轮 `<read-files>` / `<modified-files>` 清单传承），并在 L4 桌面端 `SessionCompactor` 检查点中对齐相同的文件操作延续语义。打开[交互式架构浏览器](diagrams/harness-explorer.html)查看源码与不变量。*

1. **选择覆盖范围。** 从最新检查点开始，找出其后可以安全纳入摘要的连续已完成历史。没有新的可覆盖内容就不发摘要请求。如果还有更早的未覆盖回合，且最近一个完整回合不超过 8,000 个估算 token，就尽量原样保留最近一轮。自动准入还为最大摘要、已捕获的上下文、工具和待发送消息预留空间。
2. **规划批次。** 当单批次压缩命中主会话热前缀（相同 system、含 `LocalContextSnapshot` / Ring-1 指导的归属上下文、带可协商 `toolChoice: 'none'` 的工具声明、有界压缩 `thinkingEffort` 与缓存策略）且在解锁后的 128,000 token（或模型窗口）预算内时，摘要器直接复用该热缓存并追加尾部压缩指令（落盘剥离 `<analysis>` 草稿并产出 `compaction` 遥测 Span），若遇工具调用或溢出则无缝回退到冷 JSONL 分批流程。冷路径由[分批器](../packages/coding-agent/src/context/compaction/summary-input.ts)按顺序提供证据，略去推理内容，尽量让工具调用和结果留在同一批。整组过大时，可把结果的开头和调用一起发送。分片元数据记录消息、内容块和 UTF-16 位置范围。[摘要指令](../packages/coding-agent/src/prompt/summary-instructions.ts)要求跨轮执行约束钉死（Constraint Pinning），同时 `extractPinnedConstraints` 严格从真实用户消息确定性提取硬性禁令与不变量，以不可变 `<pinned-constraints>` 区块（仅允许已校验的检查点重放消息携带 `<pinned-constraints>` XML，并在普通用户正文中剥离围栏代码块与原始标签，阻断 Compaction-Eviction 注入）连同累积 `<read-files>` 与 `<modified-files>` 清单跨多轮压缩无损传递；有界摘要组装会优先为 `<pinned-constraints>` 与文件操作清单预留字符预算，再按需截断正文。重要结论仍要对照原始证据核实。
3. **限制重试。** 摘要源上限为 8 MiB。每次请求最多 32,000 个估算输入 token，且指令、临时摘要和新证据合计最多 1 MiB。默认输出上限为 20,000 个字符。只有被识别为上下文溢出的错误才允许缩小请求重试。保留固定开销，将可变证据预算减半，最多重试 4 次，整个操作最多请求 64 次。
4. **一次提交。** 中间摘要只保存在内存里。Mico 在后续批次发送前检查模型和服务商配置，最后再次验证来源和配置才提交。失败或取消时保留原检查点。回放会移除可能把已覆盖或已改变内容重新带回来的 OpenAI Responses 续接 ID，带签名的推理元数据仍可保留在回放里。

## 8. 记忆、任务进度与日志

在 CI 案例里，「Windows 的路径断言失败」适合写进本会话的任务交接。「本项目以后都用这条命令构建 Windows 版本」可以经审批存为项目记忆。命令当时实际返回的结果则由日志保存。

| 记录 | 适用范围与更新方式 |
| --- | --- |
| 工具日志 | [执行事实](../src/main/ai/conversation/journal/tool-journal.ts)属于对应的执行尝试。缩短模型输入不会改写这些记录。 |
| 任务交接 | `RecordTaskProgress` 用 `goal`、`completed`、`next` 和 `blockers` 替换本会话的整份快照，并为引用的工作区文件自动记录 SHA-256 `dependencies` 指纹（超过 1 MiB 的文件记录大小/mtime 快照）。异步 `ReadTaskProgress` 读取最近一次成功结算的内容，压缩后仍可读取；`ReadTaskProgress` 与 `prepareHandoff` 均会对照磁盘核验 PlanFence 时效（拦截符号链接越界），若引用文件发生变更则追加 `[Derivation currency warning]` 过期提示。同项目的另一会话有自己的交接。 |
| 持久记忆 | 用户作用域跨项目共享。项目作用域绑定已登记的项目 ID，改名后仍有效。桌面端在工作区外的应用数据目录中按作用域分别存储。 |
| 检查点 | 模型摘要覆盖某个会话中截至指定位置的历史，可能遗漏细节。它不能自行保存偏好或批准命令。 |

[自动提醒](../src/main/ai/conversation/runtime.ts)要求交接中仍有待办或阻塞项、本轮固定的检查点已覆盖这份交接，且请求还有空间。之后生效的用户纠正会让旧提醒失效，直到重新记录进度。尚在等待或已经过期的纠正不会废弃已保存的交接。回放中已成功读取或更新进度时也会省略提醒。仍可在 **Handoff** 或手动读取结果中查看历史交接。

### 保存的知识如何进入请求

* **召回。** [索引](../src/main/ai/memory/recall.ts)使用用户自己输入的正文。长请求在 4,096 个 UTF-16 单元内兼取首尾。匹配时会归一化全角形式，拆分缩写与驼峰标识符（如 `HTTPServer` → `http server`），提取中文双字组合，并以统一 BM25 评分排序。直接点名记录键或命中至少两个词项，主题才有机会入选。自动索引中，项目记录优先于同键的用户记录，会校验工作区内 `evidencePaths` 的 SHA-256 指纹（底层文件变更时附加 `[Stale memory: ...]` 标注），并在序列化时将 `<` 转义为 `\u003c` 以防注入控制标签。点名主题、偏好、其他相关主题依次共享 8 KiB，主题摘要合计最多 3 条。
* **查阅。** `SearchMemory` 在指定作用域或两个可用作用域内搜索完整记录。按空白分隔的词项都要命中，键名精确匹配优先。默认返回 10 条，最多 20 条，序列化结果上限为 16 KiB。有省略时可以缩小查询范围。
* **变更。** `RememberMemory` 和 `ForgetMemory` 在两种权限模式下都需要审批。持久化写入前，确定性防投毒检查（`assertSafeMemoryWrite`）会拦截凭据/密钥、提示词注入或控制标签覆盖载荷以及隐藏的零宽/双向 Unicode 控制字符。新建键的 `expectedRevision` 为 0，修改和删除使用当前版本。发生冲突时应先检查现有记录再决定。删除后会留下版本标记，拦截旧版本的写入；删除不存在的键不会产生标记。
* **刷新。** 收到成功回执后，后续步骤会撤下相同作用域和键名下的旧版摘要。旧对话仍然保留，需要新正文时要显式读取。[记忆存储](../src/main/ai/memory/memories.ts)对每个作用域限制为 200 个键和 2 MiB（键数包括删除标记），以 POSIX `0o600` 权限原子写入 JSON，单条正文最多 4 KiB。当前采用词法召回，不在后台自动提取记忆。

[记忆契约](../packages/coding-agent/src/memory/schema.ts) · [版本过滤](../packages/coding-agent/src/memory/reference.ts) · [进度工具](../packages/coding-agent/src/tools/task-progress-tool.ts)

## 9. 流式显示、重试与恢复

[显示组装器](../packages/coding-agent/src/presentation/display.ts)会把工具调用或已生效纠正前后的正文分开，即使服务商复用了相同的流片段 ID。渲染进程合并相邻正文，最多等待 16 ms 或积累 4,096 个 UTF-16 单元。切换到不同内容块或正常结束前，会先发出已有正文。[消息列表](../src/renderer/src/components/chat/conversation/chat-message-list.tsx)按 50 ms 节流更新。用户在本地停止时，尚未发出的显示片段可能丢弃，持久快照由宿主负责。

| 遇到的情况 | Mico 如何处理 |
| --- | --- |
| 收到第一个流片段前，服务商出现可恢复的临时错误 | 在共享额度内[重试同一个已准备好的步骤](../packages/agent-core/src/loop/model-step-retry.ts)，默认整次执行尝试最多重试 4 次，保留先前工具结算结果。流内 `overloaded_error` 归类为可重试的 `rate_limit`，而 HTTP 429 计费/配额耗尽归类为不可重试错误；同时通过 `Retry-After` 上限守卫（`maxRetryAfterMs`）拒绝过长或无界等待。已开始接收片段的步骤失败后不会自动重试。 |
| 服务商报告达到输出长度上限，且没有工具调用 | 允许续写一次。再次触及长度上限时，本次尝试报错结束。若截断响应中带有工具调用，一律不派发执行，而是直接返回截断错误供模型精简参数后重试。 |
| 本次尝试触及配置的 `maxSteps` 步数上限 | 在发起下一步模型请求前抛出 `StepLimitError` 终止（`CodingAgent` 中映射为 `step_limit` 失败码）。 |
| 相同批次连续失败或跨工具交替失败振荡 | [连续 3 次相同失败或在 20 条滑窗内累计 3 次重复失败时触发提醒，累计 5 次升级为禁用工具](../packages/agent-core/src/loop/repeated-tool-failures.ts)（只要 `cacheRetention !== 'none'` 即保留 `tools` 并附加可协商的 `toolChoice: 'none'` 以保持前缀热度）并要求总结。按目标作用域清除机制会在某个文件路径或命令成功后清除该目标的失败记录，而不误清其他仍在失败的目标。禁权后再请求调用会直接返回错误，不执行操作。 |
| 连续三轮都只有一次操作，且都成功修改同一路径 | 工具可用且空间足够时，提醒模型检查差异并验证行为。提醒本身无法证明验证通过。 |
| 准备阶段卡住，或用户取消 | 取消可以结束对只读准备工作的等待，底层查询可能稍后才结束。已启动的工具仍要收尾。只有开始记录却没有已知结果时，先检查工作区。恢复流程会阻止不安全的重试。 |
| 应用重启 | 从 SQLite 重建已记录的正文、工具和生效的纠正。原实时连接和没有记录的片段无法恢复。需要手动恢复队列。 |

## 10. 如何检查一次运行

打开 **Runs** 查看尝试状态、耗时、模型步骤、工具结果、纠正、检查点事件和可用的用量数据（上游上报时包含 `cachedInputTokens` 与 `cacheWriteTokens`，同时可通过 `getSessionCacheDiagnostics` 在不放宽 `SessionDiagnosticsSchema` 严格契约的前提下汇总会话级缓存指标）。[诊断快照](../src/main/ai/conversation/diagnostics.ts)不在报告里传递提示词、参数或结果正文。详情采样覆盖最近 10 次尝试，每次最多取最近 128 个模型或工具事件，跳过载荷超过 8 KiB 的记录。用量缺失表示未知。拒绝次数优先依据结构化 `trace.errorKind = 'denied'` 统计（兼容早期日志的文案回退），包括被抑制的重复请求。这里的重复失败按工具名称统计，执行循环的失败保护则比较整批调用。

输入估算展示最近一次通过准入的请求。[测量事件](../packages/coding-agent/src/contracts/context-measurement.ts)还可报告 `shortenedToolResults` 和 `archivedToolInputs`。如果下一步在发送前被拒绝，界面可能仍显示上一步的估算值。重试前先看错误和已完成的操作。

回到 Windows 案例，应该逐一检查失败的断言、审批结果、纠正在历史中的位置，以及保存的交接。运行状态显示完成，仍需核实诊断是否正确。详见[可复现检查与开放问题](harness-evaluation.zh-CN.md)及[架构契约](design.md#main-ai-modules)。
