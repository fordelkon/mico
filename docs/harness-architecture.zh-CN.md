# 渐进式 Coding Agent Harness 架构设计

[English](harness-architecture.md) · [执行指南](agent-harness.zh-CN.md) · [设计原则](design.md) · [评估与验证](harness-evaluation.zh-CN.md)

Mico 将 AI 运行时组织为跨三个工作区包（`@mico/ai-providers`、`@mico/agent-core`、`@mico/coding-agent`）以及 Electron 桌面宿主（`src/main/ai/`）的**渐进式极简到完备 Harness 光谱**。每一层都是自包含、可独立测试、接口紧凑的深度模块，逐层向上叠加能力，而不向底层泄漏宿主细节。

本架构吸收了 [Pi（`@earendil-works/pi-*`）](https://pi.dev) v1.10.0 与前沿 Harness Engineering 的基础实践——极简工具基底、跨 Provider 消息重放规整、Prompt Caching、截断调用防护、可插拔工具操作层、只追加树状会话、切点压缩与文件操作追踪、类型化扩展钩子以及确定性 Faux Provider 测试——同时完整保留 Mico 的零第三方 SDK HTTP 适配器、fail-closed 工具审批策略和 SQLite 桌面持久化保证。

## 分层 Harness 光谱

```mermaid
flowchart TB
  L0["Level 0: Provider 基底 (@mico/ai-providers)<br/>零 SDK HTTP/SSE 适配器、跨 Provider 重放、<br/>Prompt Caching、完整 Usage 会计、Faux Provider"]
  L1["Level 1: 核心循环 Mini Harness (@mico/agent-core)<br/>runModelLoop、AgentController、类型化 AgentEvent、<br/>步数上限、重试、循环熔断、Steering 与 Follow-up"]
  L2["Level 2: 极简 Coding Harness (@mico/coding-agent)<br/>createMinimalHarness：4 工具基底、精简提示词、<br/>内存会话、可插拔 Operations、零磁盘自动发现"]
  L3["Level 3: 可扩展工作区 Harness (@mico/coding-agent)<br/>createWorkspaceHarness：SessionTree (内存/JSONL)、<br/>Extensions 钩子、Skills、项目指导、切点压缩与观测索引"]
  L4["Level 4: 耐用桌面宿主 (CodingAgent + src/main/ai)<br/>SQLite 事件日志、窗口级审批、IPC 传输、<br/>崩溃恢复与优雅关停排空"]
  L5["Level 5: 确定性评估 Harness (@mico/coding-agent)<br/>createTestHarness：隔离临时工作区 + Faux Provider、<br/>事件/用量采集、零网络验证"]

  L0 --> L1
  L1 --> L2
  L2 --> L3
  L3 --> L4
  L0 -.-> L5
  L3 -.-> L5
```

| 层级 | 公开入口 | 所属模块 | 新增能力 | 典型适用场景 |
| --- | --- | --- | --- | --- |
| **L0** | `createChatProvider`、`createFauxChatProvider` | `@mico/ai-providers` | 归一化流式传输、跨 Provider 重放清洗（`transformMessages`）、Prompt Caching、完整 `ProviderUsage`、工具参数 JSON 修复、安全错误分类 | 直接模型传输、协议测试、确定性脚本化后端 |
| **L1** | `runModelLoop`、`createAgentController` | `@mico/agent-core` | 多步模型循环、`maxSteps` / `StepLimitError`、截断工具调用防护、工具完成实时上报、结构化 `ToolExecutionTrace`（`details`/`errorKind`/`durationMs`）、`AgentEvent`、Steering 与 Follow-up 队列 | 无策略聊天循环、轻量子代理、非文件类工具代理 |
| **L2** | `createMinimalHarness` | `@mico/coding-agent` | 精简编程提示词（`promptPreset: 'minimal'`）、工具配置档（`minimal` = `Read`/`Write`/`Edit`/`Bash`）、可插拔工具 `Operations`、`withFileMutationQueue`、容错 `Edit`、进程组 `Bash` | 无头编程任务、基准测试、聚焦子代理、快速原型验证 |
| **L3** | `createWorkspaceHarness` | `@mico/coding-agent` | 只追加 `SessionTree`（`JsonlSessionStore` / 内存）、类型化 `Extension` 钩子、`AGENTS.md` 指导、技能、带文件操作追踪的切点 `compact` 与 `autoCompaction`、`branch`/`label`、可选 `ReadToolResult` 索引 | 独立 CLI/SDK 编程会话、自定义工作流、可扩展代理 |
| **L4** | `CodingAgent` + `Conversations` | `@mico/coding-agent` + `src/main/ai` | `SessionStore` 持久化（`InMemorySessionStore` 或事务性 SQLite `SessionRuntimeService`）、窗口级审批、跟进队列、诊断视图、Electron IPC 与关停排空 | Mico 桌面应用与自定义持久宿主 |
| **L5** | `createTestHarness` | `@mico/coding-agent` | 隔离临时目录 + `createFauxChatProvider` + `AgentEvent`/工具轨迹/用量采集、文件辅助方法与 `cleanup()` | 毫秒级 CI 行为测试与 Harness 回归验证 |

## 渐进式代码导览

以下所有示例均严格基于各工作区包的公开导出（`@mico/ai-providers`、`@mico/agent-core`、`@mico/coding-agent` 及 `@mico/coding-agent/contracts`）。

### Level 0：Provider 基底（`@mico/ai-providers`）

使用 `transformMessages` 规整跨 Provider 历史，并通过 `createFauxChatProvider` 确定性驱动流式响应与 Prompt Caching：

```ts
import {
  createFauxChatProvider,
  fauxResponse,
  isProviderFinish,
  transformMessages,
  type ChatProviderMessage
} from '@mico/ai-providers'

const normalized = transformMessages(
  [
    { role: 'user', parts: [{ type: 'text', text: 'Inspect README.md' }] },
    {
      role: 'assistant',
      provider: 'anthropic-compatible',
      modelId: 'claude-sonnet-4-5',
      parts: [
        { type: 'reasoning', text: 'Internal trace', signature: 'sig-1' },
        { type: 'tool-call', toolCallId: 'call:1', toolName: 'Read', argumentsJson: '{"file_path":"README.md"}' }
      ]
    }
  ] satisfies ChatProviderMessage[],
  { targetProvider: 'openai-responses', targetModelId: 'gpt-5' }
)
// 异构推理签名会被剥离，未配对的孤儿工具调用会自动补齐错误 tool-result。

const provider = createFauxChatProvider({
  responses: [fauxResponse('History normalized and cached.')],
  simulatePromptCache: true
})

const stream = await provider.stream({
  messages: normalized,
  thinkingEffort: 'none',
  cacheRetention: 'short',
  sessionId: 'session-l0',
  signal: new AbortController().signal
})

for await (const part of stream) {
  if (isProviderFinish(part)) console.log(part.reason, part.usage)
}
```

### Level 1：无策略核心循环（`@mico/agent-core`）

`createAgentController` 在 `ChatProvider` 之上提供会话状态、`maxSteps`、单飞锁、`AgentEvent` 事件订阅以及 Steering / Follow-up 队列，完全不依赖文件系统或 Node 内置模块：

```ts
import { createAgentController } from '@mico/agent-core'
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers'

const provider = createFauxChatProvider({
  responses: [
    fauxResponse('Initial summary ready.'),
    fauxResponse('Follow-up check complete.')
  ],
  simulatePromptCache: true
})

const controller = createAgentController({
  provider,
  systemPrompt: 'Answer concisely.',
  maxSteps: 6,
  cacheRetention: 'short',
  sessionId: 'session-l1'
})

const unsubscribe = controller.subscribe((event) => {
  if (event.type === 'text_delta') process.stdout.write(event.delta)
})

controller.followUp('Now verify the edge cases.')
const result = await controller.prompt('Summarize the plan.')
unsubscribe()
console.log(result.text, result.usage.totalTokens)
```

### Level 2：极简编程 Harness（`@mico/coding-agent`）

`createMinimalHarness` 提供 4 工具编程基底（`Read`、`Write`、`Edit`、`Bash`）、精简系统提示词（`promptPreset: 'minimal'`，< 600 个估算 token）与内存 `SessionTree`，且默认不扫描磁盘上的指导文件或技能：

```ts
import { createChatProvider } from '@mico/ai-providers'
import { createMinimalHarness } from '@mico/coding-agent'

const provider = createChatProvider({
  provider: 'openai-compatible',
  baseUrl: 'http://localhost:1234/v1',
  modelId: 'qwen3-coder'
})

const harness = createMinimalHarness({
  provider,
  cwd: '/path/to/repo',
  toolProfile: 'minimal',
  promptPreset: 'minimal',
  approval: 'auto-approve',
  maxSteps: 12,
  cacheRetention: 'short'
})

const result = await harness.prompt('Fix the failing assertion in src/parser.ts and run tests.')
console.log(result.text, result.toolTraces.length, result.usage.totalTokens)
```

### Level 3：可扩展工作区 Harness（`@mico/coding-agent`）

`createWorkspaceHarness` 叠加 JSONL 持久化树状会话（`JsonlSessionStore`）、`AGENTS.md` / 技能自动发现、类型化 `Extension` 钩子、原地 `branch()` / `label()`，以及支持切点保护与可选回合内触发的 `compact()` / `autoCompaction`：

```ts
import { createChatProvider } from '@mico/ai-providers'
import {
  createWorkspaceHarness,
  defineExtension,
  JsonlSessionStore
} from '@mico/coding-agent'

const guardExtension = defineExtension({
  name: 'no-force-push',
  setup(api) {
    api.registerPromptSection({
      id: 'safety',
      heading: 'Repository Safety',
      content: 'Never run destructive git history rewrites.'
    })
    api.onToolCall((event) => {
      if (event.toolName === 'Bash' && String(event.input.command ?? '').includes('--force')) {
        return { action: 'block', reason: 'Force push is disallowed by workspace policy.' }
      }
      return { action: 'allow' }
    })
  }
})

const jsonlStore = await JsonlSessionStore.open('/tmp/mico-session.jsonl', {
  cwd: '/path/to/repo'
})

const harness = await createWorkspaceHarness({
  provider: createChatProvider({
    provider: 'anthropic-compatible',
    baseUrl: 'https://api.anthropic.com/v1',
    modelId: 'claude-sonnet-4-5',
    apiKey: process.env.ANTHROPIC_API_KEY
  }),
  cwd: '/path/to/repo',
  jsonlStore,
  toolProfile: 'standard',
  extensions: [guardExtension],
  autoCompaction: { enabled: true, budgetTokens: 48_000, midTurn: true }
})

const turn1 = await harness.prompt('Audit the auth middleware.')
const branchPoint = harness.getTree().leafId

await harness.prompt('Try refactor option A.')
harness.branch(branchPoint) // 回到分叉点探索替代方案，同时保留分支 A。
await harness.prompt('Try refactor option B.')

const compaction = await harness.compact({ keepRecentTokens: 4_000 })
console.log(turn1.text, compaction.readFiles, compaction.modifiedFiles)
await harness.dispose()
```

### Level 4：耐用宿主（`CodingAgent` + `InMemorySessionStore` / SQLite `SessionStore`）

`CodingAgent` 面向任意 `SessionStore` 协调多轮准入、模型配置、标题生成、审批、实时纠正与优雅关停——无头或嵌入式宿主可直接使用 `InMemorySessionStore`，桌面应用则由 [`Conversations`](../src/main/ai/conversation/conversations.ts) 接入 SQLite `SessionRuntimeService`：

```ts
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers'
import {
  CodingAgent,
  InMemorySessionStore,
  type CodingAgentOptions
} from '@mico/coding-agent'
import type { ExecutionProfileSnapshot, TurnStreamEvent } from '@mico/coding-agent/contracts'

const runtime = new InMemorySessionStore()
const session = runtime.createSession({ cwd: '/path/to/repo', title: 'Audit' })

const provider = createFauxChatProvider({
  responses: [fauxResponse('Done.'), fauxResponse('Audit session')]
})
const configuration = {
  provider: 'ollama' as const,
  baseUrl: 'http://localhost:11434',
  modelId: 'qwen3'
}
const profile: ExecutionProfileSnapshot = {
  modelEntryId: 'local-qwen3',
  providerId: 'ollama',
  modelId: 'qwen3',
  thinkingEffort: 'none',
  configurationDigest: 'local-qwen3-v1'
}

const models: CodingAgentOptions['models'] = {
  resolveForSession: () => ({ provider, configuration, modelEntryId: profile.modelEntryId }),
  resolveForProfile: () => ({ provider, configuration, modelEntryId: profile.modelEntryId }),
  getCapabilities: provider.getModelCapabilities,
  getChatConfigurationForModelEntry: () => configuration,
  toProfile: (_config, _entryId, thinkingEffort) => ({ ...profile, thinkingEffort })
}

const agent = new CodingAgent({
  runtime,
  models,
  requestApproval: async () => true,
  maxSteps: 16,
  cacheRetention: 'short'
})

const done = Promise.withResolvers<void>()
agent.startTurn(
  {
    ownerId: 'host',
    request: {
      sessionId: session.id,
      requestId: 'req-1',
      userMessage: { role: 'user', parts: [{ type: 'text', text: 'Check status.' }] }
    }
  },
  (event: TurnStreamEvent) => {
    if (event.type === 'finish' || event.type === 'error' || event.type === 'cancelled') {
      done.resolve()
    }
  }
)

await done.promise
agent.beginShutdown()
await agent.drain()
```

### Level 5：确定性评估与测试 Harness（`@mico/coding-agent`）

`createTestHarness` 将隔离临时工作区、`createFauxChatProvider`（默认开启前缀缓存模拟）、`createWorkspaceHarness`（默认关闭磁盘自动发现）以及 `AgentEvent` / `ToolExecutionTrace` 录制整合为一个零网络测试入口：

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

## 接缝划分与深度模块归属

各层边界通过包导出与 `architecture/process-imports` 静态规则强制执行（见 [design.md](design.md#enforce-boundaries-with-mechanisms-not-vigilance)）：

| 接缝 | 提供方 → 消费方 | 深度模块封装的复杂度 |
| --- | --- | --- |
| `ChatProvider` | `@mico/ai-providers` → `@mico/agent-core` | 四套网络协议（`openai-responses`、`openai-compatible`、`anthropic-compatible`、`ollama`）、SSE 分帧、`transformMessages` 跨协议清洗、`repairJsonString`、Prompt Caching 协商、规范化 `ProviderUsage` 与隐私安全 `ProviderError` 分类。 |
| `ToolExecutionPort` 与 `ExecutionJournal` | `@mico/coding-agent` / `src/main/ai` → `@mico/agent-core` | 保证 `@mico/agent-core` 不含任何 Node 内置模块、文件 I/O 或存储依赖；`runModelLoop` 专注无策略循环，由宿主负责审批与工具执行前的预写日志。 |
| `WorkspaceOperations` | 宿主 / 测试框架 → 内置工具（`Read`、`Write`、`Edit`、`Bash`、`Glob`、`Grep`） | 将具体文件与 Shell 执行从工具契约中剥离，统一复用 `withFileMutationQueue`、`edit-diff.ts`（BOM/CRLF、模糊回退、窗口化 diff）、`truncate.ts` 首尾截断以及路径约束与审批后复核。 |
| `Extension` / `ExtensionRunner` | 扩展 → L2/L3/L4 运行时 | 统一管理类型化生命周期钩子（`onBeforeTurn`、`onAfterTurn`、`onBeforeModelStep`、`onTransformContext`、`onToolCall`、`onToolResult`、`onBeforeCompact`、`onAfterCompact`）、自定义 Zod 工具与提示词区块，并提供钩子超时与 `onToolCall` fail-closed 保护。 |
| `SessionStore` 与 `SessionTree` | 持久化后端 → `createWorkspaceHarness` / `CodingAgent` | 将回合编排与存储引擎解耦：L2/L3 与无头 L4 使用只追加 `SessionTree`（`JsonlSessionStore`、`InMemorySessionStore`），桌面宿主使用事务性 SQLite `SessionRuntimeService` 与 `SessionToolJournal`。 |

## 核心地基设计决策

### 1. 零 SDK Provider 基底与跨 Provider 重放规整（`@mico/ai-providers`）

- **统一消息转换管线（`transformMessages`）**：所有适配器在序列化前共享同一纯函数转换管线：为崩溃或中断遗留的孤儿 `tool-call` 注入合成错误 `tool-result`，跨模型/跨 Provider 剥离不兼容推理签名，并按目标协议约束清洗映射 `toolCallId` 同时保持调用与结果成对一致。
- **Prompt Caching 与完整用量会计**：`ChatProviderStreamInput` 支持 `cacheRetention`（`'none' | 'short' | 'long'`）与 `sessionId`。Anthropic 在系统块、末尾工具定义与会话尾部挂载 `cache_control` 断点（遇不支持网关自动协商降级）；OpenAI 协议透传按 Unicode 截断的 `prompt_cache_key`。四个适配器均上报规范化 `ProviderUsage`（`inputTokens`、`cachedInputTokens`、`cacheWriteTokens`、`outputTokens`、`reasoningTokens`、`totalTokens`）。
- **容错解析与隐私安全错误**：工具参数 JSON 解析在判定 `tool-input-error` 前通过 `repairJsonString` 执行保守修复（修复未转义控制字符等）；`ProviderError` 识别 20+ 家上游上下文溢出模式并排除限流误报，始终不保留原始上游错误文本。
- **一等公民 Faux Provider（`createFauxChatProvider`）**：以真实流式契约支持脚本化静态响应与动态工厂回调、模拟前缀缓存命中、逐片取消检查与完整请求记录。

### 2. 无策略核心循环（`@mico/agent-core`）

- **环境无关边界**：`@mico/agent-core` 严格不依赖 Node 内置模块、文件系统与持久化存储（由 `architecture/process-imports` 规则强制）。
- **硬协议不变量**：
  - 绝不原地修改调用方传入的 `messages` 数组。
  - 命中 `length` 截断的模型响应中携带的工具调用一律不执行，直接返回可重试的截断错误结果。
  - 通过 `maxSteps` 与 `StepLimitError` 限制失控循环。
  - 并行工具批次在每个工具结算时实时上报完成事件，但历史重放仍严格按模型提交顺序排列 `tool-result`。
- **结构化执行事实与类型化事件**：`ToolExecutionTrace` 携带可选 `details`（`JsonValue`）、`errorKind`（`'validation' | 'denied' | 'blocked' | 'aborted' | 'not_found' | 'execution'`）与单调耗时 `durationMs`；`onEvent` 提供干净的类型化 `AgentEvent` 流，同时兼容 AI SDK `UIMessageChunk`。
- **有状态 L1 控制器（`createAgentController`）**：围绕 `runModelLoop` 提供单飞并发锁、`prompt()`、`continue()`、`steer()`、`followUp()`、`abort()`、`subscribe()`、`reset()` 与 `waitForIdle()`。

### 3. 可插拔工具、精简提示词与类型化扩展（`@mico/coding-agent`）

- **可插拔 `Operations` 与并发安全**：内置工作区工具（`Read`、`Write`、`Edit`、`Bash`、`Glob`、`Grep`）支持通过 `WorkspaceOperations` 注入自定义操作后端（`ReadOperations`、`WriteOperations`、`EditOperations`、`BashOperations`、`SearchOperations`），便于虚拟化或沙箱化执行。`withFileMutationQueue` 对同一规范路径的并发写入/编辑自动串行化。
- **高保真编辑与进程组清理**：`Edit` 保留 UTF-8 BOM 与未触及行的换行符，优先精确匹配并在失败时执行保守模糊回退（`findEditMatches`），同时在结构化 `details` 中产出窗口化统一 diff（`generateWindowedDiff`）。`Bash` 在 Unix 平台启用独立进程组（`detached: true`），超时或取消时终止整棵进程树。
- **分段式动态系统提示词**：`buildSystemPrompt` 按当前启用工具动态拼装确定性区块（`identity`、`tools`、`guidelines`、`project_context`、`skills`、`memory`、`mcp` 及自定义区块），提供 `'minimal'`（< 600 个估算 token，供 L2 使用）与 `'standard'`（完整桌面策略版）两套预设。
- **类型化扩展 API**：通过 `defineExtension` 注册生命周期钩子（`onBeforeTurn`、`onAfterTurn`、`onBeforeModelStep`、`onTransformContext`、`onToolCall`、`onToolResult`、`onBeforeCompact`、`onAfterCompact`）、自定义 Zod 工具（`registerTool`）和命名提示词区块（`registerPromptSection`）。`onToolCall` 默认 fail-closed：钩子抛错或超时直接阻断执行而非静默放行。

### 4. 树状会话与切点压缩（`@mico/coding-agent`）

- **只追加 `SessionTree`**：以 `id`/`parentId` 记录 `message`、`compaction`、`branch_summary`、`context_edit`、`label`、`metadata` 节点，支持原地分支（`branch`）、非破坏性上下文替换/隐藏（`appendContextEdit`）与规范化重放投影（`buildReplayMessages`），内置 `InMemorySessionStore` 与文件持久化的 `JsonlSessionStore`。
- **安全切点与文件操作连续性**：压缩切点（`findSafeCutPoint`）绝不落在 `tool` 结果消息上，保证调用与结果成对完整；跨轮提取累积文件操作清单（`extractFileOperations` / `formatFileOperationsSection`），以 `<read-files>` 与 `<modified-files>` 区块形式在历次检查点之间延续传递。

## Pi v1.10.0 设计理念与 Mico 桌面安全保证对照

| 维度 | 吸收的 Pi v1.10.0 理念 | Mico 的本土化适配与桌面安全保证 |
| --- | --- | --- |
| **Provider 传输** | 跨 Provider 消息转换、Prompt Caching、完整用量会计、Faux Provider | 保持 Mico **零第三方 SDK** 的 HTTP/SSE 适配器（基于 `fetch`），统一通过 `transformMessages` 清洗、Anthropic `cache_control` 协商降级、OpenAI `prompt_cache_key`、不保留原始上游报错正文的 `ProviderError`，以及 `createFauxChatProvider`。 |
| **工具基底与提示词** | 4 工具默认基底（`read`、`write`、`edit`、`bash`）+ 工具驱动精简提示词 | 落地为 L2 `createMinimalHarness`（`toolProfile: 'minimal'`、`promptPreset: 'minimal'`）；L3/L4 同时保留 `read-only`、`standard` 与 `full` 配置档（含 `RunToolProgram`、`DelegateResearch`、`ReadToolResult`、技能、记忆与 MCP）。 |
| **编辑与命令可靠性** | 模糊匹配回退、BOM/CRLF 保留、统一 diff 输出、Unix 进程组终止 | 落地于 `edit-diff.ts`、`edit-tool.ts` 与 `createLocalBashOperations`，同时叠加 `withFileMutationQueue`、规范路径边界校验、受保护路径检查（`AGENTS.md`、技能目录）与审批后目标复核。 |
| **扩展钩子** | 工具/上下文/压缩生命周期钩子与自定义工具 | 以类型化 `ExtensionRunner` 实现钩子超时与 **`onToolCall` fail-closed**；扩展只可收紧（`block`、`ask`、`modify`），绝不能绕过 Mico 的权限模式、`rememberDenials` 或桌面窗口级审批对话框。 |
| **树状会话与切点压缩** | 只追加 JSONL `SessionTree`、原地分支、切点自动压缩与 `<read-files>` / `<modified-files>` | L3 `createWorkspaceHarness` 完整支持 `SessionTree`、`JsonlSessionStore`、`branch()`、`label()` 及切点手动/回合内自动压缩；L4 桌面端在 `SessionCompactor` 中追加 `<read-files>` / `<modified-files>`，并保持事务性 SQLite `SessionEventLog`、预写式 `ExecutionJournal`、已结算边界压缩以及未知工具结果阻断恢复的安全保证。 |
| **诊断与执行轨迹** | 结构化工具 `details` 与类型化生命周期事件 | `ToolExecutionTrace` 携带 `details`、`errorKind` 与 `durationMs`；`SessionToolJournal` 持久化 `cacheWriteTokens` 与 `StoredToolTrace`，桌面 `getSessionDiagnostics` 优先读取结构化 `errorKind = 'denied'`（兼容历史消息文本回退）且绝不暴露提示词或输出正文。 |

## 渐进实施进度与验收状态

- **阶段 1（架构设计文档）**：已完成 —— 渐进架构蓝图已建立（`docs/harness-architecture.md` 与 `.zh-CN.md`）。
- **阶段 2（`@mico/ai-providers` 地基重构）**：已完成 —— 落地 `transformMessages`、四个协议适配器回放/用量/缓存修复与增强、仅成功提交的 `request-negotiator`、`repairJsonString`、上下文溢出分类扩展、`discoverModels` 取消与传输加固及一等公民 `createFauxChatProvider`（17 个测试文件、239 个用例、98.30% 行覆盖率 / 88.41% 分支覆盖率）。
- **阶段 3（`@mico/agent-core` 循环与 L1 Harness）**：已完成 —— 落地 `StepLimitError` / `maxSteps`、不可变历史复制、截断工具调用防护、并行工具逐个实时结算发射（含完整日志/轨迹兜底）、结构化 `ToolExecutionTrace`（`details`/`errorKind`/`durationMs`）、类型化 `AgentEvent` 与 `AggregatedUsage`、`prepareNextStep`（透传真实 `toolsAllowed` 与 steering 可见性）/ `onAfterStep` 钩子及 L1 `createAgentController`（4 个测试文件、65 个用例、97.33% 行覆盖率 / 92.48% 分支覆盖率）。
- **阶段 4（`@mico/coding-agent` 工具、扩展与会话基底）**：已完成 —— 落地可插拔工具 `Operations`、`withFileMutationQueue`、`truncate`、`edit-diff`（BOM/CRLF 保留 + 模糊回退 + 窗口化 diff）、进程组 `Bash`、结构化 `details`/`errorKind`/`durationMs`、`ToolRegistry` 的 `beforeToolCall` 改写后并发安全性重判、`ToolProfile` / `createToolSet`、类型化 `ExtensionRunner`、分段式 `buildSystemPrompt`（`minimal` < 600 tokens 与 `standard`）、只追加 `SessionTree`（统一 `buildReplayBindings` 自动清理压缩前 OpenAI Responses 续传 ID、`InMemorySessionStore`、`JsonlSessionStore`）及 `cut-point.ts`。
- **阶段 5（L2/L3/L5 Mini Harness 与 L4 桌面集成对齐）**：已完成 —— 落地 `createMinimalHarness`（L2）、`createWorkspaceHarness`（L3）、`createTestHarness`（L5）、`CodingAgent` 新选项透传（`maxSteps`、`extensions`、`customTools`、`toolProfile`、`promptPreset`、`cacheRetention`）、L4 多轮检查点 `<read-files>` / `<modified-files>` 连续性、`StoredToolTrace` 结构化字段、`SessionToolJournal` 的 `cacheWriteTokens` 持久化，以及 `getSessionDiagnostics` 对 `errorKind = 'denied'` 的结构化统计。
- **阶段 6（文档终稿、独立审计与全仓验收）**：已完成 —— 中英文架构文档、包 README、设计原则、执行指南、评估指南与根 README 全部同步（320 个本地链接与 20 段 `strict` TypeScript 示例代码校验零错）；全部 Critical / High 评审问题修复并补齐回归测试；全仓验收全绿（`pnpm lint`、`pnpm typecheck`、`pnpm test:lint` 617 文件 0 警告 0 错误、`pnpm test`、`pnpm build` 及 5 份 `pnpm test:coverage` 门禁全过）：
  - 应用套件（`vitest run --coverage`）：112 个测试文件 / 1,407 个用例 —— **87.29% Stmts | 80.02% Branch | 87.80% Funcs | 89.78% Lines**
  - `@mico/coding-agent`：46 个测试文件 / 418 个用例 —— **87.37% Stmts | 77.76% Branch | 91.16% Funcs | 89.79% Lines**（较重构前 63.64% 行 / 57.14% 分支大幅提升）
  - `@mico/agent-core`：4 个测试文件 / 65 个用例 —— **96.52% Stmts | 92.48% Branch | 94.80% Funcs | 97.33% Lines**
  - `@mico/ai-providers`：17 个测试文件 / 239 个用例 —— **96.20% Stmts | 88.41% Branch | 94.97% Funcs | 98.30% Lines**
  - `@mico/ui`：30 个测试文件 / 148 个用例 —— **96.28% Stmts | 90.73% Branch | 89.92% Funcs | 96.72% Lines**
