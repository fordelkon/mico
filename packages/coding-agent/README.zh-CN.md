# @mico/coding-agent

[English](README.md) · [渐进架构设计](../../docs/harness-architecture.zh-CN.md) · [交互式架构浏览器](../../docs/diagrams/harness-explorer.html) · [执行指南](../../docs/agent-harness.zh-CN.md) · [评测与资料来源](../../docs/harness-evaluation.zh-CN.md)

这个工作区私有包基于 [`@mico/agent-core`](../agent-core/README.zh-CN.md) 与 [`@mico/ai-providers`](../ai-providers/README.zh-CN.md) 提供渐进式 Node 编程代理 Harness 光谱：从零磁盘自动发现的 4 工具极简 Harness（`createMinimalHarness`），到支持 JSONL 树状会话与扩展钩子的工作区 Harness（`createWorkspaceHarness`）、确定性测试 Harness（`createTestHarness`），以及耐用桌面宿主协调器（`CodingAgent`）。分层边界与架构取舍详见[渐进式 Coding Agent Harness 架构设计](../../docs/harness-architecture.zh-CN.md)。

| 入口 | 层级 | 适用场景 |
| --- | --- | --- |
| `createMinimalHarness` | L2 | 极简无头编程循环（`Read`、`Write`、`Edit`、`Bash`）、精简提示词、内存 `SessionTree`、零磁盘自动发现。 |
| `createWorkspaceHarness` | L3 | 独立 CLI/SDK 会话，包含 `SessionTree` / `JsonlSessionStore`、`defineExtension`、`branch()`、`label()`、`AGENTS.md`/技能自动发现与切点 `compact()`。 |
| `CodingAgent` | L4 | 面向 `SessionStore`（`InMemorySessionStore` 或桌面 SQLite）的耐用多会话宿主，支持审批、记忆、实时纠正、子代理调研、MCP 与关停排空。 |
| `createTestHarness` | L5 | 隔离临时工作区 + `createFauxChatProvider`，自动录制事件、工具轨迹与缓存用量，用于零网络快速测试。 |

![L0–L5 渐进式 Harness 光谱与强制包边界](../../docs/diagrams/harness/01-architecture-spectrum.zh-CN.svg)

*L0–L5 渐进式 Harness 光谱与强制包边界。打开离线[交互式架构浏览器](../../docs/diagrams/harness-explorer.html)可交互定位源码、符号与依赖路径。*

## 快速开始：极简 Harness（Level 2）

`createMinimalHarness` 以 4 工具 `minimal` 配置档（`Read`、`Write`、`Edit`、`Bash`）与精简提示词（`promptPreset: 'minimal'`，< 600 个估算 token）启动无头编程代理，且不扫描工作区中的指导文件或技能：

```ts
import { createChatProvider } from '@mico/ai-providers'
import { createMinimalHarness } from '@mico/coding-agent'

const provider = createChatProvider({
  provider: 'openai-compatible',
  baseUrl: 'http://localhost:1234/v1',
  modelId: 'qwen3-coder'
})

const harness = createMinimalHarness({ provider, cwd: '/path/to/repo', approval: 'auto-approve' })
const result = await harness.prompt('Fix the failing test in src/parser.ts and run pnpm test.')
console.log(result.text, result.toolTraces.length, result.usage.totalTokens)
```

可通过 `toolProfile`（`'minimal' | 'read-only' | 'standard' | 'full'`）切换工具集，通过 `operations`（`WorkspaceOperations`）注入虚拟或沙箱操作后端，或使用 `setActiveTools(names)` 动态启停工具。

## 可扩展工作区会话（Level 3）

`createWorkspaceHarness` 在极简运行时之上叠加只追加 `SessionTree` 持久化（`sessionFile` 或 `JsonlSessionStore`）、类型化 `Extension` 钩子（`defineExtension`）、`AGENTS.md`/技能自动发现、原地 `branch()` / `label()`，以及切点 `compact()` 与可选回合内 `autoCompaction`：

```ts
import { createChatProvider } from '@mico/ai-providers'
import { createWorkspaceHarness, defineExtension, JsonlSessionStore } from '@mico/coding-agent'

const policy = defineExtension({
  name: 'block-rm-rf',
  setup(api) {
    api.onToolCall((event) => {
      if (event.toolName === 'Bash' && String(event.input.command ?? '').includes('rm -rf')) {
        return { action: 'block', reason: 'Destructive rm -rf is blocked.' }
      }
      return { action: 'allow' }
    })
  }
})

const jsonlStore = await JsonlSessionStore.open('/tmp/session.jsonl', { cwd: '/path/to/repo' })
const harness = await createWorkspaceHarness({
  provider: createChatProvider({
    provider: 'anthropic-compatible',
    baseUrl: 'https://api.anthropic.com/v1',
    modelId: 'claude-sonnet-4-5',
    apiKey: process.env.ANTHROPIC_API_KEY
  }),
  cwd: '/path/to/repo',
  jsonlStore,
  extensions: [policy],
  autoCompaction: { enabled: true, budgetTokens: 48_000, midTurn: true }
})

await harness.prompt('Inspect src/server.ts.')
const checkpointLeaf = harness.getTree().leafId
await harness.prompt('Try refactor A.')
harness.branch(checkpointLeaf)
await harness.prompt('Try refactor B.')
const compacted = await harness.compact({ keepRecentTokens: 4_000 })
console.log(compacted.readFiles, compacted.modifiedFiles)
await harness.dispose()
```

`onToolCall` 默认 fail-closed：钩子抛出异常或超时会直接阻断工具执行，绝不会绕过授权。

## 确定性测试与配对 A/B 评测（Level 5）

`createTestHarness` 创建隔离临时工作区并内置 `createFauxChatProvider`（默认开启前缀缓存模拟），自动采集 `AgentEvent`、`ToolExecutionTrace` 与 `AggregatedUsage`。

面向 Harness 策略优化，`@mico/coding-agent` 同时导出可组合的前沿中间件（`createFrontierHarnessExtensions`：`LocalContextSnapshot`、`EditFeedbackAndBreaker` 与 SemaPLC `Edit-Voids-Verdicts` 门禁 `VerificationGate`）以及配对 A/B 评测套件（`@mico/coding-agent/eval`：`EVAL_SCENARIOS`、`runPairedEvalSuite`、`gradeScenarioWorkspace`、`verifyScenarioNegativeControl`、`exactMcNemarTest`、`pairedPermutationTest`、`formatPairedEvalMarkdown`）。可通过 `pnpm eval --suite negative-control` 离线检验负对照，或通过 `pnpm eval --suite paired-ab --protocol both --thinking low` 针对 `.env` 执行真实双协议配对评测。详见[真实模型配对 A/B 评测报告](../../docs/harness-evaluation.zh-CN.md#真实模型配对-ab-harness-评测2026-年-12-月-17-日)。

```ts
import { fauxResponse, fauxToolCall } from '@mico/ai-providers'
import { createTestHarness } from '@mico/coding-agent'

const testHarness = await createTestHarness({
  files: { 'src/greeting.ts': 'export const greeting = "hello"\n' },
  responses: [
    fauxResponse([
      fauxToolCall(
        'Edit',
        { file_path: 'src/greeting.ts', old_string: '"hello"', new_string: '"world"' },
        'call-edit-1'
      )
    ]),
    fauxResponse('Updated greeting to world.')
  ]
})

try {
  const result = await testHarness.prompt('Change greeting to world.')
  console.log(result.text, await testHarness.readFile('src/greeting.ts'))
  console.log(testHarness.eventsOfType('tool_execution_end').length, testHarness.getTotalUsage())
} finally {
  await testHarness.cleanup()
}
```

## 接入耐用宿主（Level 4）

用 `CodingAgentOptions` 创建 `CodingAgent`。宿主需要提供三项依赖；若无头宿主不需要 SQLite，可直接传入基于 `SessionTree` 实现 `SessionStore` 的 `InMemorySessionStore`。

| 选项 | 宿主职责 |
| --- | --- |
| `runtime` | 实现 `SessionStore`（或传入 `InMemorySessionStore`），预览并接受回合、提供回放历史、记录执行事实，提交检查点或压缩通知。 |
| `models` | 根据选定或已保存的执行配置解析模型服务，并提供模型能力信息。 |
| `requestApproval` | 按操作所属窗口、会话和请求取得审批决定，等待期间响应取消。 |

`CodingAgentOptions` 还支持以下可选 Harness 控制项：`maxSteps`（超限时抛出 `StepLimitError` 并映射为 `step_limit` 失败）、`extensions` / `onExtensionError`、`customTools`、`toolProfile`（`'minimal' | 'read-only' | 'standard' | 'full'`）、`excludeTools`、`operations`（`WorkspaceOperations`）、`promptPreset`（`'minimal' | 'standard'`）以及 `cacheRetention`（`'none' | 'short' | 'long'`）。

调用 `startTurn` 前，先在宿主存储中创建会话。该方法启动工作后立即返回。监听器接收流片段、重试通知、上下文测量和终态。跨回合保留同一代理实例，确保取消和压缩操作能找到正在执行的会话。

```ts
import { CodingAgent, type CodingAgentOptions } from '@mico/coding-agent'
import type { TurnStartRequest, TurnStreamEvent } from '@mico/coding-agent/contracts'

// Values supplied by the host for an existing session.
declare const host: CodingAgentOptions
declare const ownerId: string
declare const request: TurnStartRequest
declare const deliver: (event: TurnStreamEvent) => void

const agent = new CodingAgent(host)
agent.startTurn({ ownerId, request }, deliver)
```

取消时调用 `abortTurn({ ownerId, requestId })` 并等待结算。用 `compact(sessionId)` 请求生成检查点。退出时，桌面宿主先调用 `beginShutdown()` 停止接受新回合并停止压缩，保存待写入的草稿，再等待 `drain()` 完成后关闭存储。详见[桌面适配器](../../src/main/ai/conversation/conversations.ts)和[会话生命周期](../../docs/design.md#main-ai-modules)。

## 配置上下文与记忆

把 `applicationInputBudgetTokens` 设为正整数，可以覆盖默认的 48,000 个估算 token。设为 `false` 会关闭准入和模型步骤的这项预算检查。单工具历史额度、去重和独立的摘要限制仍生效。`maxSummaryChars` 默认为 20,000。

提供 `memories.openContext({ projectId })` 以返回 [MemoryContext](src/memory/schema.ts)。按已登记的项目 ID 绑定访问范围，没有项目时只开放用户作用域。`preferences(requestText)` 每行返回一条 JSON 摘要，包含 `scope`、`key` 和 `revision`。这样，更新或删除成功后，代理就能撤下旧版摘要。宿主必须对照最新存储内容检查版本，在持久化后才返回回执。详见[桌面端实现](../../src/main/ai/memory/memories.ts)。

## 纠正正在生成的回复

实现了 `TurnRunHandle.steering` 的宿主可以在准入后调用 `steerTurn({ ownerId, request })`。请求中的 `sessionId` 和 `requestId` 必须指向当前执行尝试。每条纯文本纠正使用唯一的客户端 `id`，需要确认同一次提交时复用该 ID。监听 `steering` 事件，断开连接后从宿主存储核对回执。

工具执行和审批期间，纠正保持等待状态。下一步符合输入预算后，宿主在派发前记录已应用。这表示已将纠正纳入模型输入。服务商能否收到、模型是否遵循仍需分别确认。未使用的纠正随目标尝试过期。

回放先前尝试时，宿主可把 `TurnRunHandle.turnContextEnd` 设为截至原请求和已接受上下文的回放消息数。这样，新加载的工作区信息会排在回放的模型步骤和纠正之前。省略时，上下文放在宿主提供的全部回放消息之后。

排队跟进应单独存储。[桌面宿主](../../src/main/ai/conversation/session-follow-ups.ts)在普通回合准入时重新校验队首。尚未投递的消息和未应用的纠正不会进入回放。

## 工作区调查与任务交接

项目会话可以用 `RunToolProgram` 串联有依赖关系的读取，用 `DelegateResearch` 分派相互独立的工作区问题。实现了 `SessionStore.readTaskProgress` 的宿主还会提供 `RecordTaskProgress` 和 `ReadTaskProgress`，用于保存和读取本会话的任务交接。桌面宿主从成功的工具结算中读取交接记录。

压缩后恢复待办时，如果最新交接已被本轮固定的检查点覆盖，宿主可以提供 `TurnRunHandle.checkpointTaskProgress`。有更新的用户纠正生效后，撤下旧的自动提醒。手动读取仍会返回最近保存的交接。

## 输入预算紧张时检查证据

内联目录不完整或缺失时，可以用 `SearchSkills` 分页查找允许模型自动调用的技能元数据。保持查询条件不变，把返回的 `nextOffset` 作为下一次的 `offset`。用 `LoadSkill` 按 ID 加载指令。

`ReadToolResult` 按句柄查询缩短的本地观察结果或归档的文件修改参数。可以传入可选的字面查找词 `find` 或从零开始的 UTF-16 偏移 `offset`。每页返回 `offset`、`text` 和 `nextOffset`，到达末尾时后者为 null。工具读取历史字符串，不会重新打开文件或执行命令。句柄依赖当前回放中仍有可用来源。检查工作区现状时应重新读取。

上下文测量在适用时报告应用预算、`shortenedToolResults` 和 `archivedToolInputs`。详见[上下文与回放契约](../../docs/design.md#owned-contracts-in-src)及[评测指南](../../docs/harness-evaluation.zh-CN.md)。

## 接入 MCP 工具

在 `CodingAgentOptions` 中传入可选的 `mcp` 来源，从 `@mico/coding-agent` 导入 [`McpToolSource` 和 `McpTool` 契约](src/tools/mcp-tools.ts)。项目回合调用 `snapshot()` 取得用户启用的本地缓存工具，可直接返回数组或返回 Promise。工具发现与回合准备分开，准备请求时不启动服务器。目录为空或不可用时，本地工作区工具仍可使用。

- `SearchMcpTools` 用可选的 `query` 和 `serverId` 搜索快照，精确匹配名称优先。每页最多 32 KiB，保留完整输入定义。翻页时保持筛选条件不变，将返回的 `nextOffset` 作为 `offset`。如果输入预算导致页面只保留部分条目，请缩小搜索范围。
- `CallMcpTool` 接收精确的 `serverId`、工具名 `tool` 和最多 16 KiB 的 `arguments` 对象。两种权限模式都要逐次审批。宿主在拟发送参数之外，还会收到配置中的服务器名、ID 和不含凭据的目标地址。
- 宿主的 `call(args, signal)` 必须在发送前复核工具是否启用、服务器身份和参数定义，响应取消，并返回文本或抛出可安全展示的错误。代理按不可信数据处理服务器输出，保存的 JSON 结果包含 `serverName`、`text` 和 `isTruncated`，总计最多 32 KiB。重试失败或中断的调用前先检查是否已有部分操作生效。

## 与界面共享数据

在 Node 环境中用[包根入口](src/index.ts)执行任务。共享代码、preload 和渲染进程从 [`@mico/coding-agent/contracts`](src/contracts/index.ts) 导入消息、技能、权限和会话数据。此入口提供类型及 `TurnStartRequestSchema`、`TurnStreamEventSchema` 等运行时校验器。Electron 负责 IPC 注册、发送方校验和事件投递。

## 验证这个包

在工作区根目录运行 `pnpm --filter @mico/coding-agent test`、`pnpm --filter @mico/coding-agent typecheck` 或 `pnpm --filter @mico/coding-agent test:coverage`。打开 `packages/coding-agent/coverage/index.html` 查看包级覆盖率。[应用测试套件](../../docs/testing.md#coverage-gate)还通过 SQLite 和桌面集成场景验证代理的公开接口。
