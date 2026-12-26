# @mico/protocol

[简体中文](README.zh-CN.md)

Mico shares data shapes between the desktop, agent runtime and evaluation code through two [public entries](package.json). Choose an entry by what the caller needs.

| Entry | Contents | Consumers |
| --- | --- | --- |
| [`@mico/protocol`](src/index.ts) | TypeScript types, constants, [context budgets](src/context-budget.ts), [IPC results](src/ipc-result.ts), knowledge safety and tool presentation helpers | Includes renderer and preload. The root has no runtime Zod dependency. |
| [`@mico/protocol/schemas`](src/schemas/index.ts) | Root exports plus Zod schemas and parsers | Main, shared contracts, coding agent and evaluation boundaries |

## Find a contract

| Change | Pure entry | Runtime validator |
| --- | --- | --- |
| Sandbox and approval modes, grants and scoped decisions | [Permissions](src/types/permissions.ts) | [Permission schemas](src/schemas/permissions.ts) |
| Worker roles, control commands, events and worktree state | [Subagents](src/types/subagent.ts) | [Subagent schemas](src/schemas/subagent.ts) |
| `RunCode` loadouts, epochs and nested tool calls | [Code Mode](src/types/code-mode.ts) | [Code Mode schemas](src/schemas/code-mode.ts) |

Keep [pure agent defaults](src/types/agent-defaults.ts) aligned with the [desktop settings parser](../../src/shared/ipc/schemas/agent-settings.ts). Preserve `sandboxMode` and `approvalMode` independently. Projecting them to the legacy `permissionMode` loses information.

## Change a contract

1. Define the shared shape under [`src/types/`](src/types/). Keep constants there when both the pure entry and a validator need them. Inside this package, import the owning sibling file directly.
2. If a boundary reads untrusted data, pair the type with a schema under [`src/schemas/`](src/schemas/). Check the relevant exports. [Turn types](src/types/turn.ts) and [turn schemas](src/schemas/turn.ts) illustrate this split.
3. Follow the consumer. [AgentHost frames](src/types/agent-host.ts) describe versioned commands and events. Desktop method names and channel-specific validation live in [the IPC manifest](../../src/shared/IpcChannel.ts) and [desktop contracts](../../src/shared/ipc/contracts.ts). See [the desktop call path](../../docs/architecture/desktop-host.md#typed-ipc-boundary-and-sender-teardown).
4. Exercise [type alignment and frame validation](src/schemas/protocol-boundary.test.ts) with `pnpm --filter @mico/protocol typecheck` and `pnpm --filter @mico/protocol test`. For import restrictions see [design and ownership](../../docs/design.md).

Keep runtime code independent of platform APIs and product services. Both entries allow type-only imports from `ai`. Only the schemas entry may import Zod.
