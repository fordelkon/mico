# Mico

**A desktop AI workspace for conversations, code, and visible agent work.**

Chat with your models, work inside a project, and follow the steps behind an answer. Mico brings streaming responses, file changes, terminal output, and tool approvals into one desktop interface.

Mico is an early-stage, open-source project built with Electron, React, and TypeScript. Connect a local model or your own provider to get started.

![Mico progressive coding agent harness architecture from L0 provider adapters through L5 deterministic evaluation.](docs/diagrams/harness/01-architecture-spectrum.svg)

[Architecture view assessment](docs/harness-architecture.md#architecture-view-assessment) · [Explore the desktop architecture](#architecture-maps) · [Trace a turn](docs/agent-harness.md) · [简体中文](docs/agent-harness.zh-CN.md)

## What you can do

- **Keep conversations with their projects.** Switch workspaces, revisit saved conversations, and search your history.
- **Follow a response as it arrives.** Read streaming Markdown and highlighted code, expand reasoning when the provider supplies it, or stop an answer and continue the conversation.
- **Adjust a running reply.** Type a plain-text correction and choose **Steer**. Mico waits for the current model step and any tools to finish. Decide pending approvals separately. Check the correction in the conversation to see whether it reached the next step. If the reply stops first, you can copy the correction and send it again.
- **Queue a separate task.** Press Ctrl+Enter (Cmd+Enter on macOS) or choose **Queue** to send plain text after a successful reply. Preview, edit or remove pending messages above the composer. Reorder a focused item with Alt+Up or Alt+Down. In the editor, Ctrl+Enter or Cmd+Enter saves and Esc cancels. Choose **Pause queue** to keep messages on hold after editing. After a stop, failure or restart, choose **Resume queue** to continue.
- **Inspect the work behind the answer.** Browse file reads, diffs, search results, and shell output alongside the conversation in expandable tool details. During streaming, expanding a read or reasoning step preserves that view as more steps arrive.
- **Review actions before they run.** When the selected permission mode requires approval, Mico shows the requested operation so you can allow or deny it. A shield in the sidebar marks conversations and collapsed projects with pending approvals; denying an operation suppresses further prompts for that exact tool and input during the same attempt.
- **Choose your models.** Connect Ollama, LM Studio, or endpoints using OpenAI Responses, Chat Completions, and Anthropic Messages. Adjust reasoning effort where supported.
- **Bring project context and skills.** Invoke skills with `$` and start manual compaction with `/`. Turn on **Settings → Skills → Suggest reusable skills** to review workflows after successful checks. Approved workflows become [manual project skills](packages/coding-agent/src/tools/save-skill.ts).
- **Continue longer conversations.** Open the input estimate to inspect the last request and summarize completed history without replacing your draft. Open **Runs** to see attempts, tool outcomes, checkpoints, corrections and available usage.
- **Connect MCP tools.** Open **Settings → MCP servers** to discover and select tools from a trusted local program or HTTP service. Review each call before it runs. See [setup and limits](docs/mcp.md).
- **Reuse saved knowledge.** Ask Mico to remember, find, or forget user and project knowledge. Memory writes require approval. New turns can recall preferences and topic summaries relevant to your request.
- **Split up project research.** Follow read-only workers, expand their reports and inspect failures. Open a read sequence to see how one step supplies the next. When the agent saves progress, open **Handoff** beside the project name to review blockers, copy next steps and check completed work.
- **Make the workspace comfortable.** Choose light, dark, or system appearance, theme presets, and code highlighting themes. Resize the sidebar and navigate with keyboard shortcuts.

## Architecture maps

Read the [architecture view assessment](docs/harness-architecture.md#architecture-view-assessment) for the coverage assessment, durability and trust-boundary diagrams, and links to the ADRs that explain the major trade-offs.

Start with the SVG previews on GitHub. For interactive diagrams, open the HTML files from a local checkout and keep them together in [docs/diagrams](docs/diagrams/) so the links between maps work offline.

| Question | Archify map | Source entry |
| --- | --- | --- |
| What is outside Mico and where are the trust boundaries? | [System context](docs/diagrams/mico-system-context.html) · [SVG](docs/diagrams/mico-system-context.svg) | [System context source](docs/diagrams/archify/mico-system-context.json) |
| What is durable before display and how does recovery stop unsafe retries? | [Durable turn and recovery](docs/diagrams/mico-durability-recovery.html) · [SVG](docs/diagrams/mico-durability-recovery.svg) | [Durability source](docs/diagrams/archify/mico-durability-recovery.json) |
| How does a chat action reach the desktop host? | [Desktop architecture](docs/diagrams/mico-architecture.html) · [SVG](docs/diagrams/mico-architecture.svg) | [Chat workspace](src/renderer/hooks/chat/use-chat-workspace.ts) → [Preload bridge](src/preload/desktop-api.ts) → [IPC registration](src/main/ipc/register.ts) |
| Where do desktop and headless agents share execution? | [Coding agent](docs/diagrams/mico-coding-agent.html) · [SVG](docs/diagrams/mico-coding-agent.svg) | [Session host](src/main/ai/session/session-host.ts) · [Model loop](packages/agent-core/src/loop/model-loop.ts) |
| How do four protocols produce the same stream? | [AI providers](docs/diagrams/mico-ai-providers.html) · [SVG](docs/diagrams/mico-ai-providers.svg) | [Protocol registry](packages/ai-providers/src/provider-registry.ts) · [Provider factory](packages/ai-providers/src/create-provider.ts) |
| When does a reply become visible and when is it saved? | [Desktop turn](docs/diagrams/mico-runtime-workflow.html) · [SVG](docs/diagrams/mico-runtime-workflow.svg) | [Chat transport](src/renderer/services/ai-transport/electron-chat-transport.ts) · [Turn settlement](packages/coding-agent/src/runtime/turn/settlement.ts) |
| Which tool calls can run or be retried? | [Tool execution and recovery](docs/diagrams/mico-tool-execution.html) · [SVG](docs/diagrams/mico-tool-execution.svg) | [Tool registry](packages/coding-agent/src/tools/registry.ts) · [Run recovery](src/main/ai/session/runs.ts) |
| When do streamed arguments form a tool call? | [Chat Completions stream](docs/diagrams/mico-provider-stream.html) · [SVG](docs/diagrams/mico-provider-stream.svg) | [SSE adapter](packages/ai-providers/src/adapters/openai-compatible.ts) · [Tool call assembler](packages/ai-providers/src/streaming/tool-calls.ts) |

## How the coding agent works

Follow a CI investigation from the first message through tool approval, context compaction and recovery. The guide explains when a correction reaches the model and how the agent can inspect an earlier tool result without rerunning the command.

| Guide | English | 简体中文 |
| --- | --- | --- |
| Interactive harness explorer | [Harness explorer (5 views, EN/中文, path trace)](docs/diagrams/harness-explorer.html) | [交互式 Harness 浏览器（5 视图、中英切换、路径追踪）](docs/diagrams/harness-explorer.html) |
| Progressive architecture | [Harness architecture (L0–L5)](docs/harness-architecture.md) | [渐进式 Harness 架构设计](docs/harness-architecture.zh-CN.md) |
| Execution and recovery | [Coding agent harness](docs/agent-harness.md) | [编程代理如何执行与恢复任务](docs/agent-harness.zh-CN.md) |
| Evidence and limits | [Harness evaluation](docs/harness-evaluation.md) | [评测方法与能力边界](docs/harness-evaluation.zh-CN.md) |
| Coding agent package | [Coding agent package](packages/coding-agent/README.md) | [Coding Agent 包指南](packages/coding-agent/README.zh-CN.md) |
| Agent core loop | [Agent core loop](packages/agent-core/README.md) | [Agent Core 核心循环](packages/agent-core/README.zh-CN.md) |
| AI providers | [AI providers](packages/ai-providers/README.md) | [AI Providers 协议基底](packages/ai-providers/README.zh-CN.md) |

## Get started

### Run from source

Install **Node.js 26 or later** and a host-provided **pnpm**, then run these commands from the repository root. The repository requires Node 26 through `package.json` and `.nvmrc`.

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

Mico reserves the maximum output from the context window when budgeting input and summaries. If you leave maximum output blank, Mico reserves a quarter of the window up to 16,384 tokens. Ollama receives the window size directly. Remote providers enforce their own limits.

In **Settings → Chat**, choose the model and thinking depth for new conversations. Changing models in an empty chat updates the same selection. **Last used** follows the last thinking depth in this app session. OpenAI and Anthropic adapters omit temperature when sending reasoning requests. Choose **Off** to use a custom temperature.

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
| `pnpm build` | Type-check and build the application |
| `pnpm test:e2e --project=electron` | Run local Electron scenarios after building |

For packaging, use `pnpm build:mac`, `pnpm build:win`, or `pnpm build:linux` on the appropriate platform. See [CI and release procedures](docs/ci.md) for packaging and signing details.

The Electron host owns storage, approvals, and event delivery. [`@mico/coding-agent`](packages/coding-agent/README.md) orchestrates coding sessions, tools, skills, and context compaction. It runs the model loop from [`@mico/agent-core`](packages/agent-core/README.md) against [`@mico/ai-providers`](packages/ai-providers/README.md). The renderer uses shared components from [`@mico/ui`](packages/ui/README.md).

- [Design and ownership](docs/design.md)
- [Coding agent guides](#how-the-coding-agent-works)
- [Development and verification](docs/agent-guide.md)
- [Electron testing and isolation](tests/e2e/README.md)
- [Contribution instructions for AI agents](AGENTS.md) and [optional context loading](docs/agent-context-loading.md)

## Inspiration

Mico draws on [Pi](https://github.com/earendil-works/pi), [OpenAI Codex](https://github.com/openai/codex), and [dsh](https://github.com/deepseek-ai/deepseek-harness) for agent-runtime ideas; the interface pairs Mico's Looseleaf paper-and-ink UI language with ideas from [shadcn/ui](https://ui.shadcn.com/), [Lody](https://github.com/LodyAI/Lody), and the community's [Open Claude UI analysis](https://openclaudeui.com/docs).

## License

[GNU Affero General Public License v3.0](LICENSE).
