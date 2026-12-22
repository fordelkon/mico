# @mico/coding-agent

[English](README.md) · [架构](../../docs/harness-architecture.zh-CN.md) · [执行指南](../../docs/agent-harness.zh-CN.md) · [评测](../../docs/harness-evaluation.zh-CN.md)

基于 [agent-core](../agent-core/README.zh-CN.md) 与 [ai-providers](../ai-providers/README.zh-CN.md) 的 Node 编程代理 Harness。渲染进程和预加载脚本只能导入 `@mico/coding-agent/contracts`。参见[执行图](../../docs/diagrams/mico-coding-agent.zh-CN.html)与[工具恢复图](../../docs/diagrams/mico-tool-execution.zh-CN.html)。

## 入口选型

| 层级 | 导出 | 宿主获得的能力 |
| --- | --- | --- |
| L2 | `createMinimalHarness` | 内存 `SessionTree`，不自动从磁盘发现项目指导或技能。 |
| L3 | `createWorkspaceHarness` | 发现项目指导和技能，支持分支、工作区回退和压缩。提供 `sessionFile` 或 `jsonlStore` 才会持久化到 JSONL。 |
| L4 | `CodingAgent` | 协调多会话，宿主提供存储、模型选择和审批。 |
| L5 | `createTestHarness` | 临时工作区、脚本化的 `createFauxChatProvider`、事件、工具轨迹和用量，供离线测试使用。 |

**L2 和 L3 默认使用 `toolProfile: 'minimal'`、`promptPreset: 'minimal'` 和 `approval: 'auto-approve'`。** 有工作区时包含 `Read`、`Write`、`Edit` 和 `Bash`。内置技能工具需要 `full`。已有模型服务和工作区路径时，可按以下方式只开放三个读取工具。

```ts
import { createWorkspaceHarness } from '@mico/coding-agent'

const session = await createWorkspaceHarness({
  provider, cwd, toolProfile: 'read-only', approval: 'deny-all'
})
try {
  await session.prompt('Locate the CI configuration and cite the relevant lines.')
} finally {
  await session.dispose()
}
```

`deny-all` 拒绝进入审批回调的请求，普通读取仍可执行。需要人工审批时传入 `approval` 函数。在 L3 中，`branch()` 改变历史分支，`checkpointWorkspace()` 和 `rewindWorkspace()` 还通过影子 Git 仓库或内存跟踪文件。请在空闲时执行这些操作。

## Harness、工具与扩展契约

- [L2/L3 控制器](src/harness/controller.ts)通过 `AgentHistoryPort` 接入 `createAgentController`。[工具配置](src/tools/workspace-tools.ts)还包括 `read-only`（Read、Glob、Grep）、`standard`（minimal 加 Glob 和 Grep）和 `full`（额外工具取决于宿主提供的能力）。先用 `includeTools` 筛选内置工具，再合并自定义工具，最后应用 `excludeTools`。自定义工具与 `WorkspaceOperations` 需要单独审核。
- [`setActiveTools()`](src/harness/active-tools.ts)能禁止执行某个工具，同时保留其缓存声明。新增前缀里没有的工具、关闭缓存或指定 `rebuildPrefix: true` 时会重建前缀。
- 项目文件、快照和技能描述不得写入系统提示词。通过 `buildAttributedContextMessages` 按用户角色标注来源。[工具执行层](src/tools/registry.ts)校验改写后的输入并检查权限。`onToolCall` 报错或超时会阻止调用。即使启用 `acceptEdits`，项目指导、技能目录、钩子和构建配置等受保护路径仍会请求审批。审批后再次验证目标。同一路径的改动串行执行。`Bash` 过滤环境变量。操作系统隔离需要另行启用。
- `defineExtension` 的钩子覆盖回合、模型步骤、上下文、工具和压缩。可选的 [`createFrontierHarnessExtensions()`](src/extensions/builtin/frontier.ts) 组合默认启用本地上下文、编辑反馈和验证检查。推理强度调度与 `SpecCritic` 需要显式配置。桌面端启动时不会安装这组扩展。

## 持久化宿主（`CodingAgent`）不变量与陷阱

[桌面启动流程](../../src/main/main.ts)把模型、记忆、MCP 和设置传给 [SessionHost](../../src/main/ai/session/session-host.ts)。它提供 `runtime`（SQLite `SessionStore`）、`models` 和按窗口、会话及请求隔离的 `requestApproval`。L4 默认使用 standard 提示词和 full 工具配置。跨回合复用同一实例。默认设置包括 `cacheRetention: 'short'` 和 `collectPerformanceMetrics: true`。关闭时先调用 `beginShutdown()`，保存草稿，等待 `drain()` 完成，再关闭存储。

- 派发前记录意图，产生副作用前记录启动，发布结果前记录结算。启动后无结果会阻止不安全的重试。同一次尝试内记住被拒绝的工具与输入。重试 `steerTurn` 时复用客户端 ID。`applied` 只表示纠正已进入准备好的输入。
- [回合上下文](src/runtime/turn/context.ts)把静态工作区资料放在历史之前。把 `TurnRunHandle.turnContextEnd` 设在本轮请求和已接受指令之后、重放的工具与纠正之前。动态技能匹配、交接和记忆在这里插入。后续已生效的纠正会使旧的 `checkpointTaskProgress` 提醒失效。
- 技能目录先尝试在 4 KiB 内列出全部条目，放不下再尝试项目条目。本轮请求可额外附上最多 3 个匹配项。`SearchSkills` 查找元数据，`LoadSkill` 加载指令，`ReadSkillResource` 读取技能目录内的文本。手动技能只授权本轮显式调用的精确 ID。启用提取后，文件改动通过可识别的检查时可能触发 [`SaveSkill`](src/tools/save-skill.ts) 提议。批准后新建仅手动调用的项目技能，无法覆盖已有文件。
- `memories.openContext({ projectId })` 绑定用户和项目作用域。自动摘要会抑制完全重复的记录并排除已拒绝项。第一步固定记忆引用，以后续较新的回执为准。通过 `SearchMemory` 核对证据和版本。桌面端两种权限模式都要求审批记忆变更和技能保存。

## 在输入压力下核查证据

L4 按[模型输入额度](../../README.zh-CN.md#模型设置)计算，缺省回退到 48,000 个估算 token。`applicationInputBudgetTokens` 可以降低上限，设为 `false` 会关闭准入和步骤的输入限制，工具与摘要上限仍有效。L3 可以开启 `autoCompaction`，支持在回合中途压缩。L4 在新回合准入前检查。自动压缩连续失败三次后会暂停。

两者共用[摘要生成器](src/context/compaction/summarizer.ts)。模型上限也约束缓存前缀请求（默认 128,000 个 token）和按序分批的回退请求（32,000）。在 `maxSummaryChars`（默认 20,000）内，先依次为约束、文件操作、已核实的失败尝试和句柄预留空间，再放入正文。约束块无法容纳时停止生成。

`ReadToolResult` 按 UTF-16 偏移量分页读取历史结果，不会重复执行工具。压缩后内存中最多保留 16 个相关句柄。检查 `breakdown`、`shortenedToolResults` 和 `archivedToolInputs`。即使 `fork` 继承了父代理工具声明，研究子代理也只允许读取。

## 接入 MCP 工具

`McpToolSource.snapshot()` 只读缓存元数据，不启动服务器。超过 16 个工具或 12 KiB 参数定义时，[`SearchMcpTools`](../../docs/agent-harness.zh-CN.md#mcp) 对宽泛匹配延迟返回完整参数定义。此时关键词搜索默认返回 5 条摘要。沿 `nextOffset` 翻页或指定 `includeSchema: true`。`CallMcpTool` 接受最多 16 KiB 的参数。先校验，**两种模式下均须逐次单独审批**。审批后复核服务器身份、启用状态与参数定义。搜索页和结果包均限制为 32 KiB。内联文本（12 KiB）视为不可信数据。重试前核查外部效果。

## 契约与验证

使用 `pnpm --filter @mico/coding-agent` 分别执行 `test`、`typecheck` 或 `test:coverage`。`pnpm eval --suite context-offline` 检查脚本化行为。`context-live` 和配对编程任务会访问模型服务。直接运行 `pnpm eval` 默认执行会产生费用的诊断。
