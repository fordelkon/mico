# Mico

[简体中文](README.zh-CN.md) · [Get started](#get-started) · [Architecture](docs/architecture/README.md) · [Evaluation](docs/architecture/evaluation-and-verification.md)

**A desktop AI workspace for conversations, code, and visible agent work.**

Chat with your models, work inside a project, and follow the steps behind an answer. Mico brings streaming responses, file changes, terminal output, and tool approvals into one desktop interface.

Mico is an early-stage, open-source project built with Electron, React, and TypeScript. Connect a local model or your own provider to get started.

## What you can do

- **Keep conversations with their projects.** Switch workspaces, revisit saved conversations, and search your history.
- **Follow a response as it arrives.** Read streaming Markdown and highlighted code, expand reasoning when the provider supplies it, or stop an answer and continue the conversation.
- **Adjust a running reply.** Type a plain-text correction and choose **Steer**. Mico waits for the current model step and any tools to finish. Decide pending approvals separately. Check the correction in the conversation to see whether it reached the next step. If the reply stops first, you can copy the correction and send it again.
- **Queue a separate task.** Press Ctrl+Enter (Cmd+Enter on macOS) or choose **Queue** to send plain text after a successful reply. Preview, edit or remove pending messages above the composer. Reorder a focused item with Alt+Up or Alt+Down. In the editor, Ctrl+Enter or Cmd+Enter saves and Esc cancels. Choose **Pause queue** to keep messages on hold after editing. After a stop, failure or restart, choose **Resume queue** to continue.
- **Inspect the work behind the answer.** Browse file reads, diffs, search results, and shell output alongside the conversation in expandable tool details. During streaming, expanding a read or reasoning step preserves that view as more steps arrive.
- **Review actions before they run.** When the selected permission mode requires approval, Mico shows the requested operation so you can allow or deny it. A shield in the sidebar marks conversations and collapsed projects with pending approvals; denying an operation suppresses further prompts for that exact tool and input during the same attempt.
- **Choose your models.** Connect Ollama, LM Studio, or endpoints using OpenAI Responses, Chat Completions, and Anthropic Messages. Adjust reasoning effort where supported.
- **Bring project context and skills.** Invoke linted, trust-graded skills with `$` and summarize completed history with `/compact`. Turn on **Settings → Skills → Suggest reusable skills** to review workflows after successful checks. Approved workflows become [manual project skills](packages/coding-agent/src/tools/knowledge/save-skill.ts).
- **Continue longer conversations.** Type `/context` to inspect the last request's estimated input, available space, and 8-bucket token breakdown locally. Let the agent fold completed sub-investigations with `FoldContext`, search or slice full CAS-backed tool outputs with `ReadToolResult`, or run `/compact` when idle. Open **Runs** to inspect normalized attempts, tool outcomes, checkpoints, corrections, and usage.
- **Connect MCP tools.** Open **Settings → MCP servers** to discover and select tools from a trusted local program or HTTP service. Check the destination and arguments when prompted. See [setup and limits](docs/architecture/session-runtime.md#mcp).
- **Reuse saved knowledge.** Ask Mico to remember a preference across projects or a rule for one workspace. Review its source, edit it or forget it in **Settings → Memory**.
- **Follow delegated work.** Open **Agents** in the right sidebar to inspect activity and pending decisions. For isolated worktrees, review diffs and conflicts under **Changes**. Write access depends on the workspace, role and available OS isolation.
- **Inspect code execution.** Expand `RunCode` to see nested calls. Open **Handoff** beside the project name to review completed work, blockers and next steps.
- **Make the workspace comfortable.** Choose light, dark, or system appearance, theme presets, and code highlighting themes. Resize the sidebar and navigate with keyboard shortcuts.

## Architecture maps

The desktop host and the headless `createAgentSession` factory share [CodingAgent](packages/coding-agent/src/runtime/coding-agent.ts) from [`@mico/coding-agent`](packages/coding-agent/README.md). It checks the input budget, calls the [model loop](packages/agent-core/src/loop/model-loop.ts), and executes nested scripts on the standalone [`@mico/code-mode`](packages/code-mode/README.md) QuickJS sandbox. The [tool registry](packages/coding-agent/src/tools/core/registry.ts) checks permissions and dispatches calls, while desktop non-session adapters consume leaf helpers through `@mico/coding-agent/knowledge` and `@mico/coding-agent/sandbox`.

| Entry point | Path to the runtime | History and consent |
| --- | --- | --- |
| Desktop | React → [renderer API](src/renderer/api/) → isolated preload → [main IPC](src/main/ipc/handlers/chat.ts) → [SessionHost](src/main/ai/session/session-host.ts) | Separate SQLite databases hold sessions, memory, catalogs and provider settings. The owning window handles interactive approval. An unknown tool outcome blocks retry of that turn. |
| Headless | [createAgentSession](packages/coding-agent/README.md#entry-points) → [AgentSession](packages/coding-agent/src/runtime/agent-session.ts) | An in-memory tree supports optional JSONL persistence. The default session uses minimal tools and denies requests for approval. |
| Tests | [createTestHarness](packages/coding-agent/src/testing.ts) → same session factory. The [eval package](packages/eval/README.md) re-exports this helper. | A temporary workspace and scripted provider isolate the test. This helper defaults to automatic approval. |

**Trace a request.** The transport subscribes before sending. Main checks the sender and input. Text can appear while the model step is in progress. The host records final tool results before publishing them. MCP lookup reads a local catalog. Calling the server requires authorization and catalog checks.

![How the renderer, preload, main process and agent packages connect on desktop.](docs/diagrams/mico-architecture.svg)

[Interactive desktop map](docs/diagrams/mico-architecture.html) · [Context and approval](docs/diagrams/mico-context-assembly.html) · [Architecture hub](docs/architecture/README.md) · [Find the code](docs/architecture/layered-harness.md#where-to-change-behavior) · [Decision records](docs/adr/README.md)

Start with the SVG previews on GitHub. For interactive diagrams, open the HTML files from a local checkout and keep them together in [docs/diagrams](docs/diagrams/) so the links between maps work offline. All nine maps are available in English and Simplified Chinese. Links between maps stay in the selected language.

| Question | Diagram | Source entry |
| --- | --- | --- |
| What is outside Mico and where are the trust boundaries? | [System context](docs/diagrams/mico-system-context.html) · [SVG](docs/diagrams/mico-system-context.svg) | [System context source](docs/diagrams/specs/mico-system-context.json) |
| What is durable before display and how does recovery stop unsafe retries? | [Durable turn and recovery](docs/diagrams/mico-durability-recovery.html) · [SVG](docs/diagrams/mico-durability-recovery.svg) | [Durability source](docs/diagrams/specs/mico-durability-recovery.json) |
| How does a chat action reach the desktop host? | [Desktop architecture](docs/diagrams/mico-architecture.html) · [SVG](docs/diagrams/mico-architecture.svg) | [Chat workspace](src/renderer/hooks/chat/use-chat-workspace.ts) → [Preload bridge](src/preload/desktop-api.ts) → [IPC registration](src/main/ipc/register.ts) |
| How do the coding agent, Code Mode sandbox and desktop host fit together? | [Coding agent](docs/diagrams/mico-coding-agent.html) · [SVG](docs/diagrams/mico-coding-agent.svg) | [Session host](src/main/ai/session/session-host.ts) · [Tool assembly](packages/coding-agent/src/runtime/tools/workspace-tools.ts) |
| How do skills, memory and MCP reach a model step? | [Context and approval](docs/diagrams/mico-context-assembly.html) · [SVG](docs/diagrams/mico-context-assembly.svg) | [Context assembly](packages/coding-agent/src/runtime/context/turn-capture.ts) · [MCP host](src/main/ai/mcp/servers.ts) |
| How do four protocols produce the same stream? | [AI providers](docs/diagrams/mico-ai-providers.html) · [SVG](docs/diagrams/mico-ai-providers.svg) | [Protocol registry](packages/ai-providers/src/provider-registry.ts) · [Provider factory](packages/ai-providers/src/create-provider.ts) |
| When does a reply become visible and when is it saved? | [Desktop turn](docs/diagrams/mico-runtime-workflow.html) · [SVG](docs/diagrams/mico-runtime-workflow.svg) | [Chat transport](src/renderer/services/ai-transport/electron-chat-transport.ts) · [Turn settlement](packages/coding-agent/src/runtime/turn/active-turn.ts) |
| Which tool calls can run or be retried? | [Tool execution and recovery](docs/diagrams/mico-tool-execution.html) · [SVG](docs/diagrams/mico-tool-execution.svg) | [Tool registry](packages/coding-agent/src/tools/core/registry.ts) · [Run recovery](src/main/ai/session/runs.ts) |
| When do streamed arguments form a tool call? | [Chat Completions stream](docs/diagrams/mico-provider-stream.html) · [SVG](docs/diagrams/mico-provider-stream.svg) | [SSE adapter](packages/ai-providers/src/adapters/openai-compatible.ts) · [Tool call assembler](packages/ai-providers/src/streaming/tool-calls.ts) |

## How the coding agent works

Follow a CI investigation from the first message through tool approval, context compaction and recovery. The guide explains when a correction reaches the model and how the agent can inspect an earlier tool result without rerunning the command.

[View the six layers from protocol adapters to evaluation](docs/diagrams/harness/01-architecture-spectrum.svg) · [What each map covers](docs/architecture/layered-harness.md#architecture-view-assessment)

| Guide | English | 简体中文 |
| --- | --- | --- |
| Interactive harness explorer | [Harness explorer (5 views, EN/中文, path trace)](docs/diagrams/harness-explorer.html) | [交互式 Harness 浏览器（5 视图、中英切换、路径追踪）](docs/diagrams/harness-explorer.html) |
| Architecture hub | [Architecture hub](docs/architecture/README.md) | [架构总览](docs/architecture/README.zh-CN.md) |
| Progressive architecture (L0–L5) | [Layered harness](docs/architecture/layered-harness.md) | [渐进式 Harness 架构设计](docs/architecture/layered-harness.zh-CN.md) |
| Session runtime & recovery | [Session runtime](docs/architecture/session-runtime.md) | [会话执行与中断恢复](docs/architecture/session-runtime.zh-CN.md) |
| Storage & durability (4 SQLite DBs) | [Storage and durability](docs/architecture/storage-and-durability.md) | [存储与持久化架构](docs/architecture/storage-and-durability.zh-CN.md) |
| Context, compaction & memory | [Context and memory](docs/architecture/context-and-memory.md) | [上下文、压缩与双时态记忆](docs/architecture/context-and-memory.zh-CN.md) |
| Tools, skills & MCP | [Tools, skills, and MCP](docs/architecture/tools-skills-mcp.md) | [工作区工具、技能与 MCP](docs/architecture/tools-skills-mcp.zh-CN.md) |
| Desktop host & IPC | [Desktop host](docs/architecture/desktop-host.md) | [桌面宿主与 IPC](docs/architecture/desktop-host.zh-CN.md) |
| Provider protocols & replay | [Provider protocols](docs/architecture/provider-protocols.md) | [Provider 协议与重放规整](docs/architecture/provider-protocols.zh-CN.md) |
| Evaluation & TLA+ verification | [Evaluation and verification](docs/architecture/evaluation-and-verification.md) | [评测、形式化验证与基准](docs/architecture/evaluation-and-verification.zh-CN.md) |
| MCP connections and approval | [MCP guide](docs/architecture/session-runtime.md#mcp) | [MCP 接入与审批](docs/architecture/session-runtime.zh-CN.md#mcp) |
| Context and approval diagram | [Context assembly](docs/diagrams/mico-context-assembly.html) | [上下文组装与 MCP 审批](docs/diagrams/mico-context-assembly.zh-CN.html) |
| Coding agent harness | [Coding agent](packages/coding-agent/README.md) | [编程智能体套件](packages/coding-agent/README.zh-CN.md) |
| QuickJS Code Mode sandbox | [Code Mode](packages/code-mode/README.md) | [Code Mode 沙箱](packages/code-mode/README.zh-CN.md) |
| Agent core loop | [Agent core loop](packages/agent-core/README.md) | [Agent Core 核心循环](packages/agent-core/README.zh-CN.md) |
| AI providers | [AI providers](packages/ai-providers/README.md) | [AI Providers 协议基底](packages/ai-providers/README.zh-CN.md) |
| Protocol contracts | [Protocol](packages/protocol/README.md) | [共享协议](packages/protocol/README.zh-CN.md) |
| Evaluation and fixtures | [Evaluation package](packages/eval/README.md) | [评测包](packages/eval/README.zh-CN.md) |
| Shared components | [UI package](packages/ui/README.md) | [共享 UI](packages/ui/README.zh-CN.md) |

## Get started

### Run from source

Install **Node.js 26 or later** and **pnpm 12** as specified in [package.json](package.json). Run these commands from the repository root.

```sh
pnpm install
pnpm dev
```

### Connect a model

1. Open **Settings → Providers**.
2. Configure a provider's base URL and API key if required. Use **Add custom provider** for your own endpoint.
3. Fetch or add models, then enable the provider and the models you want to use.
4. Return to the conversation and choose a model in the composer.
5. Choose a workspace folder and start a conversation.

### Model settings

In **Settings → Providers**, use **Add model** on a custom provider or the sliders beside an existing model to set its display name, context window, maximum output, and temperature. Clear a value to restore its default.

Mico subtracts the maximum output from the context window when budgeting input and summaries. Leave maximum output blank to reserve a quarter of the window, rounded up and capped at 16,384 tokens. For example, **8K** gives 8,192 tokens, with 6,144 available for input and 2,048 reserved for output. With no known window, the desktop falls back to 48,000 estimated input tokens. Ollama receives the configured window directly. Remote providers enforce their own limits.

In **Settings → Chat**, choose the model and thinking depth for new conversations. Changing models in an empty chat updates the same selection. **Last used** follows the last thinking depth in this app session. OpenAI and Anthropic adapters omit temperature when sending reasoning requests. Choose **Off** to use a custom temperature.

- **Context → Edit limits** updates the same model entry as Providers. Other chats using that model share the change. **Auto-compaction** can summarize completed turns at 70%, 80% or 90% of the estimated input budget. **Off** keeps the hard input limit and manual `/compact`. The **Compaction model** defaults to the conversation model. Choosing another provider sends it completed history, including tool results, for manual and automatic summaries.
- **Tools** applies to the next turn in every chat. **Read-only** limits tools to Read, Glob and Grep. **No tools** keeps project instructions, explicit skill context and saved context available while disabling calls. With **Default** tools, use **Skill selection → Manual** to omit the automatic catalog and invoke skills with `$`.
- **Settings → General → Tool model** controls the model and thinking level for chat titles. The selected model receives the first user message. Chat tool calls stay with the conversation model.
- **Settings → Permissions** sets containment and approval separately for new chats. The default is **Workspace · Request**. Adjust either in the composer. **Auto** may use a model to assess requests and incur charges. Review or revoke existing permissions under **Approval grants**.
- **Settings → Agents → Code checks → Code Mode** controls `RunCode`. With default tool access, choose **Off**, **Hybrid** or **Code-only**. The **Hybrid** default offers code execution alongside individual tools.

Ollama uses its native API. For LM Studio, start its local server and add a Chat Completions-compatible provider. See the [provider guide](packages/ai-providers/README.md#supported-providers) for supported protocols and base URL behavior.

Model availability, tool calling, and reasoning support depend on the provider and model. Mico does not include a hosted model service. Conversations are stored locally; requests and their included context are sent to the provider you configure.

## Development

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Run the Electron app with the development server |
| `pnpm lint` | Apply lint fixes and formatting |
| `pnpm typecheck` | Check the application and workspace packages |
| `pnpm test:lint` | Check lint without modifying files |
| `pnpm test` | Run application and workspace unit tests |
| `pnpm test:coverage` | Check coverage for the app and all workspace packages |
| `pnpm verify:tla` | Verify all discovered TLA+ models for retries, queues, compaction, MVCC memory, approvals, and MCP revalidation |
| `pnpm eval --suite context-offline` | Check context budgets, recall and tool discovery without API credentials |
| `pnpm eval --suite code-mode-offline` | Check nested calls, approval replay, branch storage and worker interruption offline |
| `pnpm eval --suite context-live --protocol both` | Compare model behavior using both configured endpoints. **Consumes API quota.** See [setup and limits](docs/architecture/evaluation-and-verification.md#live-context-evaluation). |
| `pnpm build` | Type-check and build the application |
| `pnpm test:e2e --project=electron` | Run local Electron scenarios after building |

For packaging, use `pnpm build:mac`, `pnpm build:win`, or `pnpm build:linux` on the appropriate platform. See [CI and release procedures](docs/ci.md) for packaging and signing details.

- [Design and ownership](docs/design.md)
- [Architecture hub](docs/architecture/README.md)
- [Shared UI components](packages/ui/README.md)
- [Coding agent guides](#how-the-coding-agent-works)
- [Development and verification](docs/agent-guide.md)
- [Electron testing and isolation](tests/e2e/README.md)
- [Contribution instructions for AI agents](AGENTS.md) and [optional context loading](docs/agent-context-loading.md)

## Inspiration

Mico draws on [Pi](https://github.com/earendil-works/pi), [OpenAI Codex](https://github.com/openai/codex), and [dsh](https://github.com/deepseek-ai/deepseek-harness) for agent-runtime ideas; the interface pairs Mico's Looseleaf paper-and-ink UI language with ideas from [shadcn/ui](https://ui.shadcn.com/), [Lody](https://github.com/LodyAI/Lody), and the community's [Open Claude UI analysis](https://openclaudeui.com/docs).

## License

[MIT License](LICENSE).
