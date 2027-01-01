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

Start with **sessions**. The host accepts a request, the loop prepares context for each step, and authorized tools act on the workspace. The desktop journal keeps execution evidence for recovery and retry.

[![Host entry, decisions during an attempt and the resources they touch](docs/diagrams/mico-domains.svg)](docs/diagrams/mico-domains.html)

[Open the interactive map](docs/diagrams/mico-domains.html) · [Browse diagrams by domain](docs/architecture/README.md) · [Glossary](CONTEXT.md) · [Design decisions](docs/adr/README.md)

## How the coding agent works

- [Trace a turn](docs/architecture/session-runtime.md) to see when corrections and queued messages take effect.
- [Check tool authorization](docs/architecture/tools-skills-mcp.md) to distinguish a proposal, consent and execution.
- [Assess retry eligibility](docs/architecture/storage-and-durability.md) by checking for writes interrupted before settlement.
- [Choose an entry point](docs/architecture/layered-harness.md) by comparing storage and approval policies for desktop, headless and test sessions.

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
