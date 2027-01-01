# @mico/protocol

[简体中文](README.zh-CN.md)

Mico shares data shapes between the desktop, agent runtime and evaluation code through two [public entries](package.json). Choose an entry by what the caller needs.

| Entry | Contents | Consumers |
| --- | --- | --- |
| [`@mico/protocol`](src/index.ts) | TypeScript types, constants, [context budgets](src/context-budget.ts), [IPC results](src/ipc-result.ts), [attributed context](src/attributed-context.ts), [text truncation](src/text-truncation.ts), [tool capabilities](src/tool-capabilities.ts), [line diff](src/line-diff.ts), knowledge safety and tool presentation helpers | Includes renderer and preload. The root has no runtime Zod dependency. |
| [`@mico/protocol/schemas`](src/schemas/index.ts) | Root exports plus Zod schemas and parsers | Main, shared contracts, coding agent and evaluation boundaries |

## Find a contract

[`TurnStartRequest.source`](src/types/turn.ts) selects the input. Omit it for a new message. A queued input pairs `{ kind: 'queued', itemId }` with `queuedTurnRequestId(itemId)`. A retry uses a fresh request ID and `{ kind: 'retry', runId }` targeting the last failed or interrupted run. The [validator](src/schemas/turn.ts) rejects old retry flags and mismatched queue keys.

| Change | Pure entry | Runtime validator |
| --- | --- | --- |
| Sandbox and approval modes, grants and scoped decisions | [Permissions](src/types/permissions.ts) | [Permission schemas](src/schemas/permissions.ts) |
| Worker roles, assignments, events and worktree state | [Subagents](src/types/subagent.ts) | [Subagent schemas](src/schemas/subagent.ts) |
| Live tool output and nested calls | [Tool output](src/types/tool-output.ts) | [Turn schemas](src/schemas/turn.ts) |
| `RunCode` loadouts, epochs and nested tool calls | [Code Mode](src/types/code-mode.ts) | [Code Mode schemas](src/schemas/code-mode.ts) |
| Memory enums, defaults, records and tool/write inputs | [Memory](src/types/memory.ts) | [Memory schemas](src/schemas/memory.ts) |

Keep [pure agent defaults](src/types/agent-defaults.ts) aligned with the [desktop settings parser](../../src/shared/ipc/schemas/agent-settings.ts). Preserve `sandboxMode` and `approvalMode` independently. Projecting them to the legacy `permissionMode` loses information.

## Change a contract

1. Define the shared shape under [`src/types/`](src/types/). Keep constants there when both the pure entry and a validator need them. Inside this package, import the owning sibling file directly.
2. If a boundary reads untrusted data, pair the type with a schema under [`src/schemas/`](src/schemas/). Check the relevant exports. [Turn types](src/types/turn.ts) and [turn schemas](src/schemas/turn.ts) illustrate this split.
3. Follow the consumer. In-process sessions call `CodingAgent` directly. Desktop uses named channels from [the IPC manifest](../../src/shared/IpcChannel.ts) and validates each operation through [desktop contracts](../../src/shared/ipc/contracts.ts), including [worker controls](../../src/shared/ipc/schemas/agents.ts). See [the desktop call path](../../docs/architecture/desktop-host.md#typed-ipc-boundary-and-sender-teardown).
4. Exercise [type alignment and payload validation](src/schemas/protocol-boundary.test.ts) with `pnpm --filter @mico/protocol typecheck` and `pnpm --filter @mico/protocol test`. For import restrictions see [design and ownership](../../docs/design.md).

Keep runtime code independent of platform APIs and product services. Both entries allow type-only imports from `ai`. Only the schemas entry may import Zod.
