# Archify diagram optimization prompts

Run these prompts against the repository at the target revision. Keep each output source-backed and regenerate the HTML and SVG together. The prompts follow Archify's recommended shape of 8–12 core components, one primary path, explicit external dependencies and trust boundaries, with supporting detail in cards.

## 1. Desktop system context and container map

```text
Analyze this repository at HEAD and refine the desktop architecture diagram from docs/diagrams/archify/mico-architecture.json.

Keep the overview readable with 8–12 core components and one primary path. Add the external User, registered project workspace/filesystem, configured LLM provider endpoint, reviewed MCP server, and Electron/OS runtime. Keep Renderer, Preload/shared contracts, Main host, agent packages, session storage, provider storage, and desktop services as the internal containers.

Show the trust boundaries between Renderer, Preload, Main, local persistence, and external systems. Label every relationship with a protocol, request, event, or data flow. Use security edges for sender/schema validation, approval, revalidation, and external side effects. Put detailed Models, Memories, Workspaces and MCP rationale in cards instead of adding more edges.

Attach source paths and line ranges for every node. Add decision cards for ADR-001 typed IPC, ADR-003 layered host, and ADR-006 side-effect governance. Keep the existing drilldowns to coding-agent, runtime-workflow, ai-providers and tool-execution. Do not hand-edit generated HTML or SVG.
```

## 2. Durable turn and recovery workflow

```text
Create or refine mico-durability-recovery as a workflow for one durable desktop turn.

Use four lanes: Renderer, IPC, Agent runtime and SQLite session store. Keep 10–14 primary nodes. The main path is renderer subscription → sender/schema verification → admission budget decision → safe compaction or rejection → beginTurn checkpoint/profile pin → intent journal → provider and approved tool dispatch → settlement journal → display publication → replay/recovery.

Show explicit branches for compaction failure, renderer loss, cancellation, shutdown drain, restart recovery and an unknown started tool outcome. Unknown outcomes must block automatic retry. Retry must use the original checkpoint and execution profile. Label edges with IPC channels, durable event names or replay operations.

Use these sources: packages/coding-agent/src/runtime/turn/admission.ts, packages/coding-agent/src/runtime/turn/executor.ts, packages/coding-agent/src/runtime/turn/settlement.ts, src/main/ai/session/journal/event-log.ts, src/main/ai/session/journal/tool-journal.ts, src/main/ai/session/journal/checkpoints.ts, src/main/ai/session/journal/replay.ts, src/main/ai/session/runs.ts and src/main/desktop/lifecycle.ts. Add cards for journal-before-publication, safe cut points and restart behavior.
```

## 3. Trust boundaries and side-effect governance

```text
Create or refine mico-trust-boundaries as an architecture/data-flow diagram.

Use lanes or regions for Renderer, Preload, Main host, Tool runtime and External side effects. Show named window.api, sender and schema gate, intent and extension review, permission policy, window-scoped approval, post-approval canonical target revalidation, journaled start, scrubbed environment, OS sandbox, settlement and replay.

Add separate paths for reviewed MCP catalog → revision-pinned connection → pre-call verification and for memory write → anti-poisoning check → evidence freshness check → durable receipt. Use dashed audit/replay edges and security edges for every authority transition. Keep external filesystem, shell, MCP and memory effects visually distinct.

Use these sources: src/preload/desktop-api.ts, src/main/ipc/define-channel.ts, src/main/ipc/renderer-sender-gate.ts, packages/coding-agent/src/tools/registry.ts, packages/coding-agent/src/tools/permissions.ts, packages/coding-agent/src/tools/execution/interceptors.ts, packages/coding-agent/src/tools/execution/batch.ts, src/main/ai/session/approvals.ts, src/main/ai/mcp/ and src/main/ai/memory/. Add a card for ADR-006.
```

## 4. Provider negotiation and normalized stream

```text
Refine the provider diagram without expanding the desktop overview.

Keep four protocol adapters and one normalized provider contract. Show provider selection → isolated feature negotiation → at most three distinct attempts → remembered fallback → request serialization → normalized stream parts → replay projection. Include Chat Completions streamed tool-call fragments as a focused drilldown, not as additional overview edges.

Label HTTP, SSE, NDJSON, tool-call assembly and replay normalization. Add a card explaining why negotiation is bounded and why provider-specific branches do not enter agent-core.

Use these sources: packages/ai-providers/src/create-provider.ts, packages/ai-providers/src/provider-registry.ts, packages/ai-providers/src/transport/request-negotiator.ts, packages/ai-providers/src/adapters/, packages/ai-providers/src/streaming/ and packages/ai-providers/src/replay/. Add a card for ADR-004.
```

## Acceptance checks

- Every diagram has a title, scope, legend, source provenance and repository revision.
- Every node has a responsibility and technology.
- Every relationship is directional and labelled.
- The overview contains one primary path and no more than 12 core components.
- Runtime diagrams include success, failure, cancellation and recovery branches where relevant.
- Generated HTML and SVG are regenerated together and pass `visual-check --require-provenance`.
- Existing drilldown links remain valid.
