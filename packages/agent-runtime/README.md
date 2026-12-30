# @mico/agent-runtime

[简体中文](README.zh-CN.md) · [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.md) · [Layered harness](../../docs/architecture/layered-harness.md) · [Session runtime](../../docs/architecture/session-runtime.md)

This package is the top-level batteries-included composition layer over [`@mico/coding-agent`](../coding-agent/README.md) and all five `@mico/plugin-*` packages (`plugin-governance`, `plugin-code-mode`, `plugin-context`, `plugin-knowledge`, `plugin-subagents`) for desktop [`SessionHost`](../../src/main/ai/session/session-host.ts) and [`@mico/eval`](../eval/README.md). It holds zero direct heavy runtime dependencies (only workspace packages plus `zod`; QuickJS, MXC, and YAML remain inside their owning plugins) and zero mirrored domain directories (`context/`, `tools/`, `extensions/`, `workspace/`, `governance/`, `agents/`, `kernel/`).

## Entry points

| [Public export](src/index.ts) | Use it for | Ownership |
| --- | --- | --- |
| [`createAgentSession`](src/presets/create-agent-session.ts) / [`AgentSession`](src/runtime/agent-session.ts) | Batteries-included headless session | Composes `CodingAgent` with `InMemorySessionStore` (or `JsonlSessionStore` via `storage.sessionFile`). Accepts [`SessionOptions`](src/presets/session-options.ts); defaults `policy.approval` to `'deny-all'`. Call `dispose()`. |
| [`CodingAgent`](src/runtime/coding-agent.ts) | Multi-session desktop and custom host runtime | Coordinates turn admission, steering, follow-ups, automatic/manual compaction, subagent control, and title generation against an injected [`SessionStore`](src/ports/index.ts). |
| [`WorktreePool`](src/assembled-bridges.ts), [`createFrontierHarnessExtensions`](src/assembled-bridges.ts), [`createSpecCriticExtension`](src/assembled-bridges.ts), [`createWorktreeWorkerBashOperations`](src/assembled-bridges.ts), [`assertWritableWorkerSandboxSupported`](src/assembled-bridges.ts), [`createPatchVerifyCommandRunner`](src/assembled-bridges.ts) | Cross-plugin DI bridges ([`assembled-bridges.ts`](src/assembled-bridges.ts)) | Wires governance shell/IFC/sandbox backends, knowledge YAML syntax checking, context observations/receipts/anti-cheat scanners, code-mode child `RunCode` / edit plans, and subagent isolation together. |
| [`createWorkspaceTools`](src/runtime/workspace-tools.ts) | Profile-based workspace tool assembly | Composes `minimal`, `read-only`, `standard`, and `full` tool sets across core tools, Code Mode, MCP, memory, skills, observations, and subagent delegation. |
| [`ports/*`](src/ports/index.ts) & [`thread-store.ts`](src/ports/thread-store.ts) | Durable host storage contracts | Defines `SessionStore`, `TurnRunHandle`, `PendingTurnContext`, `ProviderUserMessage`, and re-exports governance, Code Mode, and subagent store ports. |
| [`ModelSelection`](src/models/model-selection.ts) / [`ModelSelectionError`](src/models/model-selection.ts), [`restoreInterruptedReply`](src/presentation/display.ts), [`toStoredToolTrace`](src/presentation/tool-trace-presentation.ts) | Model selection and display/trace presentation | Normalizes model profile selection (`models/*`) and maps settled/interrupted tool traces into UI/storage payloads (`presentation/*`). |
| [`createTestHarness`](src/testing.ts) / [`createKernelTestHarness`](src/testing.ts) (`@mico/agent-runtime/testing`) | Scripted full-runtime test workspace | Spins up an isolated temp workspace over `createAgentSession` with `createFauxChatProvider`. Only this helper defaults to `'auto-approve'`. Call `cleanup()`. |

## Run an assembled session

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createAgentSession } from '@mico/agent-runtime'

export async function inspectWorkspace(provider: ChatProvider, cwd: string) {
  const session = await createAgentSession({
    provider,
    cwd,
    tools: { profile: 'read-only' },
    policy: { approval: 'deny-all' },
    limits: { maxSteps: 6 }
  })
  try {
    const result = await session.prompt('Summarize the workspace packages and test scripts.')
    return result.aborted ? null : result.text
  } finally {
    await session.dispose()
  }
}
```

## Boundaries and invariants

- **Composition-only ownership**: Owns only top-level orchestration (`runtime/*`, `presets/*`, `models/*`, `presentation/*`, [`title-instructions.ts`](src/prompt/title-instructions.ts), [`memory-session-store.ts`](src/session/memory-session-store.ts), [`thread-store.ts`](src/ports/thread-store.ts), and [`assembled-bridges.ts`](src/assembled-bridges.ts)) plus cross-plugin integration suites under `tests/` (for example, [`protocol.test.ts`](tests/tools/protocol.test.ts), [`orchestration.test.ts`](tests/agents/orchestration/orchestration.test.ts), and [`worktree-pool.test.ts`](tests/agents/isolation/worktree-pool.test.ts)). Domain logic stays in `@mico/coding-agent` and the five `@mico/plugin-*` packages.
- **Single cross-plugin DI hub**: [`assembled-bridges.ts`](src/assembled-bridges.ts) is the sole place wiring all five plugins' structural DI ports (including internal `SubagentCoordinator`, `createRunCodeTool`, `createEditPlanTools`, `checkWrittenFileSyntax`, and `executePatchTransaction`), keeping sibling plugins strictly acyclic.
- **Headless safety and storage defaults**: [`createAgentSession`](src/presets/create-agent-session.ts) defaults `policy.approval` to `'deny-all'` and stores turns in [`InMemorySessionStore`](src/session/memory-session-store.ts) unless `storage.sessionFile` opts into `JsonlSessionStore`. Re-exported plugin symbols in [`src/index.ts`](src/index.ts) give desktop and eval callers one stable runtime façade without pulling plugin internals.
- **Formal turn-admission and queue models**: Owns 4 TLA+ specifications in `models/`: [`CompactionTurnAdmission.tla`](models/CompactionTurnAdmission.tla), [`FollowUpQueue.tla`](models/FollowUpQueue.tla), [`HeadlessTurnAdmission.tla`](models/HeadlessTurnAdmission.tla), and [`SteeringQueue.tla`](models/SteeringQueue.tla) (see [Formal Verification (TLA+)](../../docs/architecture/evaluation-and-verification.md#formal-verification-tla)).

## Verification

Run `pnpm --filter @mico/agent-runtime test`, `pnpm --filter @mico/agent-runtime typecheck`, and `pnpm run verify:tla`.
