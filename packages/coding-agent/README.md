# @mico/coding-agent

This private workspace package runs coding sessions in a Node host. `CodingAgent` prepares project instructions, skills, remembered context, and workspace tools for each turn. It coordinates model selection, streaming, recovery, and context compaction using [`@mico/agent-core`](../agent-core/README.md).

## Connect a host

Construct a `CodingAgent` with `CodingAgentOptions`. The host supplies three required dependencies.

| Option | Host responsibility |
| --- | --- |
| `runtime` | Implement `SessionStore` to preview and accept turns, supply replay history, record execution facts, and commit checkpoints or compaction notices. |
| `models` | Resolve a provider for the selected or saved execution profile and supply model capabilities. |
| `requestApproval` | Obtain a decision for the requested tool operation, scoped to its owner, session, and request. Honor cancellation while waiting. |

Create the session in the host store before calling `startTurn`. The method starts work and returns immediately. Its listener receives streamed chunks, retry and context measurements, and the terminal outcome. Keep the agent instance across turns so cancellation and compaction address the active session work.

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

Use `abortTurn({ ownerId, requestId })` to cancel a turn and await settlement. Use `compact(sessionId)` to request a checkpoint. At shutdown the desktop host calls `beginShutdown()` to close turn admission and stop compaction, saves pending drafts, and awaits `drain()` before closing storage. See the [desktop adapter](../../src/main/ai/conversation/conversations.ts) and [session lifecycle](../../docs/design.md#main-ai-modules).

## Update an active reply

Hosts that implement `TurnRunHandle.steering` can call `steerTurn({ ownerId, request })` after admission. Set the request's `sessionId` and `requestId` to the active attempt. Give each plain-text correction a unique client `id` and reuse that ID if the same submission needs confirmation. Listen for `steering` events and reconcile receipts from host storage after a disconnect.

An update stays pending through tool execution and approval. Once the next request fits the input budget, the host records the correction as applied before dispatch. This records inclusion in model input. Provider delivery and the model's response are separate outcomes. Unused updates expire with their target attempt.

## Workspace research and handoffs

Project sessions can chain dependent reads with `RunToolProgram` and assign independent workspace questions with `DelegateResearch`. Hosts that implement `SessionStore.readTaskProgress` also expose session-scoped handoffs through `RecordTaskProgress` and `ReadTaskProgress`. The desktop host reads these from successful tool settlements.

To restore pending work after compaction, hosts can supply `TurnRunHandle.checkpointTaskProgress` when the latest handoff is covered by the turn's pinned checkpoint. The agent includes it only when it fits the remaining input budget. Context measurements report the active application budget and any shortened tool results. See [context and replay contracts](../../docs/design.md#owned-contracts-in-src).

## Connect MCP tools

Pass an optional `mcp` source in `CodingAgentOptions`. Import the [`McpToolSource` and `McpTool` contracts](src/tools/mcp-tools.ts) from `@mico/coding-agent`. For a project turn, `snapshot()` returns the locally cached tools the user enabled. It can return an array or a promise. Keep discovery separate from turn setup so preparing a request never launches a server. An empty or unavailable catalog leaves local workspace tools usable.

- `SearchMcpTools` searches the snapshot by optional `query` and `serverId`. Each page contains complete input schemas within 32 KiB. Supply the returned `nextOffset` as `offset` with the same filters for the next page.
- `CallMcpTool` takes the exact `serverId`, `tool` name and an `arguments` object of up to 16 KiB. Both permission modes require approval for each call. The host receives the configured server name, ID and credential-free target alongside the proposed input.
- The host's `call(args, signal)` must recheck the enabled tool, server identity and argument schema before sending, honor cancellation and return text or throw a safe error. The agent treats server output as untrusted data. It stores a JSON result with `serverName`, `text` and `isTruncated` within 32 KiB. Check for partial effects before repeating a failed or interrupted call.

## Share data with the UI

Use the Node [package root](src/index.ts) for execution. Import message, skill, permission, and session data from [`@mico/coding-agent/contracts`](src/contracts/index.ts) in shared code, preload, and renderer. This entry exposes types and runtime validators such as `TurnStartRequestSchema` and `TurnStreamEventSchema`. Electron owns IPC registration, sender validation, and event delivery.

## Verify this package

From the workspace root, run `pnpm --filter @mico/coding-agent test`, `pnpm --filter @mico/coding-agent typecheck`, or `pnpm --filter @mico/coding-agent test:coverage`. Open `packages/coding-agent/coverage/index.html` for the package suite's coverage report. SQLite and desktop integration scenarios also exercise the public agent in the [application suite](../../docs/testing.md#coverage-gate).
