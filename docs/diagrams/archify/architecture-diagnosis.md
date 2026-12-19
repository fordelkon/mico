# Architecture Diagnosis

## Scope

This diagnosis covers the desktop architecture map and the shared execution seam after the ToolExecutionPort refactor. The findings are source-backed and keep existing process and package ownership intact.

## Completed optimization

- **Narrowed ToolExecutionPort**. `ToolExecutionPort.executeBatch` now accepts one `ToolBatchRequest` object containing calls, cancellation, output streaming, and settlement callbacks. This keeps request invariants together and reduces positional-argument misuse.
  - Sources: `packages/agent-core/src/contracts.ts:46-57`, `packages/agent-core/src/loop/tool-batch.ts:193-211`.
  - Adapters: `packages/coding-agent/src/harness/active-tools.ts`, `packages/coding-agent/src/tools/delegate-research-tool.ts`, and `packages/coding-agent/src/tools/registry.ts`.
  - Compatibility: `ToolRegistry` keeps a deprecated positional overload for direct consumers while internal callers use the request-object seam.
- **Named SessionStore dependency views**. `TurnAdmissionStore`, `SessionProfileStore`, `SessionCompactionReadStore`, `SessionCompactionStore`, and `SessionTitleStore` now define the exact operations consumed by each runtime seam. The public `SessionStore` facade and concrete stores remain unchanged.
  - Consumers updated: turn admission and executor, model profile, automatic and manual compaction, and the package root type exports.
  - This keeps persistence ownership in the session store while reducing knowledge each caller needs about unrelated operations.
- **Shared OpenAI request context**. OpenAI-compatible and OpenAI Responses adapters now use one internal header builder for JSON content type, bearer authentication, and session affinity. Custom authorization and affinity headers retain precedence, while protocol-specific request bodies and stream parsers remain in their adapters.
  - Sources: `packages/ai-providers/src/transport/request-context.ts`, `packages/ai-providers/src/adapters/openai-compatible.ts`, and `packages/ai-providers/src/adapters/openai-responses.ts`.

- **Workspace settings domain seam**. `useWorkspaceSettings` now owns workspace IPC, loading, rename, archive and error state, leaving the page focused on rendering.
  - Source: `src/renderer/components/settings/workspaces/use-workspace-settings.ts`.

## Findings for the next iteration

- **Renderer IPC concentration**. Direct `window.api` access remains spread across 29 renderer files. MCP settings now use `useMcpServers` as the first domain hook seam. Workspace, skills, and provider settings remain follow-up candidates.
  - Candidate seams: `useMcpServers`, `useWorkspaceSettings`, `useSkillsCatalog`, and `useProviderLibrary`.
- **SessionStore interface breadth**. The facade still combines turn admission, profile persistence, compaction, rename, and progress operations for host implementations. The named dependency views above address internal caller coupling. A future host-level split can wait until separate persistence adapters are needed.
  - Source: `packages/coding-agent/src/session/session-store.ts`.
- **Large renderer orchestration modules**. `chat-composer.tsx` and `use-chat-sessions.ts` still combine state, IPC, and presentation. Extract internal controllers without changing their public renderer interfaces.

## Diagram update

The desktop architecture source now labels the ToolExecutionPort seam and links its contract source. Existing drilldowns remain unchanged.

## Verification

- `git diff --check` passed.
- `pnpm typecheck` passed with the user-provided Node and pnpm.
- `pnpm lint` passed after removing generated Archify and Corepack temporary files.
- Archify 3.4.0 finalized all eight diagrams with validate, deliver, check, and provenance gates passing.
- Archify visual checks reached provenance but could not capture screenshots because Chrome GPU initialization and DevTools pipes failed on Windows.
- The architecture source parses as JSON.
