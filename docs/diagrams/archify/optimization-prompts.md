# Archify diagram optimization prompts

Run these prompts against the repository at the target revision. Keep each output source-backed and regenerate the HTML and SVG together. The prompts follow Archify's recommended shape of 8–12 core components, one primary path, explicit external dependencies and trust boundaries, with supporting detail in cards.

Canonical architecture references: [Architecture hub](../../architecture/README.md), [ADR index](../../adr/README.md), and the active Archify specs in this directory ([mico-architecture.json](mico-architecture.json), [mico-system-context.json](mico-system-context.json), [mico-durability-recovery.json](mico-durability-recovery.json), [mico-context-assembly.json](mico-context-assembly.json), [mico-tool-execution.json](mico-tool-execution.json), [mico-ai-providers.json](mico-ai-providers.json), [mico-provider-stream.json](mico-provider-stream.json)).

## 1. Desktop system context and container map

```text
Analyze this repository at HEAD and refine the desktop architecture diagram from docs/diagrams/archify/mico-architecture.json.

Keep the overview readable with 8–12 core components and one primary path. Add the external User, registered project workspace/filesystem, configured LLM provider endpoint, reviewed MCP server, and Electron/OS runtime. Keep Renderer, Preload/shared contracts, Main host, agent packages (@mico/coding-agent, @mico/agent-core, @mico/ai-providers), the 4 SQLite WAL databases (sessions.db, memory.db, catalog.db, providers.db), and desktop services as the internal containers.

Show the trust boundaries between Renderer, Preload, Main, local persistence (MVCC leases, CAS blobs + FTS5, bi-temporal memory.db, catalog.db FTS5, providers.db), and external systems. Label every relationship with a protocol, request, event, or data flow. Use security edges for sender/schema validation, approval, revalidation, Lethal Trifecta escalation, and external side effects. Put detailed Models, Memories, Workspaces, Skills/MCP catalog and 12 TLA+ formal verification rationale in cards instead of adding more edges.

Attach source paths and line ranges for every node (including src/main/data/sessions/database.ts, src/main/data/memory/database.ts, src/main/data/catalog/database.ts, src/main/data/providers/database.ts, src/main/data/mvcc.ts, and src/main/data/cas-blob-store.ts). Add decision cards for ADR-001 typed IPC, ADR-003 layered host, ADR-006 side-effect governance, ADR-007 SQLite MVCC/CAS storage, ADR-008 hybrid retrieval & context folding, and ADR-009 12 formal TLA+ models. Keep the existing drilldowns to mico-coding-agent, mico-runtime-workflow, mico-context-assembly, mico-ai-providers and mico-tool-execution. Do not hand-edit generated HTML or SVG.
```

## 2. Durable turn and recovery workflow

```text
Create or refine docs/diagrams/archify/mico-durability-recovery.json as a workflow for one durable desktop turn.

Use four lanes: Renderer, IPC, Agent runtime and SQLite WAL storage (sessions.db + CAS blobs). Keep 10–14 primary nodes. The main path is renderer subscription → sender/schema verification → MVCC lease acquisition (session_leases) → admission budget decision (EMA [0.6, 1.8] + 8-bucket breakdown) → safe compaction (cache-rebuild ROI gate, 3-failure breaker, 5-class TypeCompact triage, validateCompactionSummary) or rejection → beginTurn checkpoint/profile pin → session_nodes + tool_ledger intent journal → provider and approved tool dispatch → CAS artifact_handles/artifact_chunks_fts + settlement journal → display publication → replay/recovery.

Show explicit branches for compaction failure/circuit-open, renderer loss, cancellation, shutdown drain, restart recovery, and an unknown started tool outcome (tool_ledger state = started / unknown_pending_reconcile). Unknown outcomes must block automatic retry. Retry must use the original checkpoint and execution profile. Include context_folds and session_constraints persistence plus 16 retained <eviction-landmarks> CAS handles and <verified-dead-ends> across compaction. Label edges with IPC channels, durable event/table names or replay operations.

Use these sources: packages/coding-agent/src/runtime/turn/admission.ts, packages/coding-agent/src/runtime/turn/executor.ts, packages/coding-agent/src/runtime/turn/settlement.ts, packages/coding-agent/src/runtime/compaction/automatic.ts, packages/coding-agent/src/context/compaction/cut-point.ts, packages/coding-agent/src/context/compaction/summarizer.ts, src/main/data/sessions/migrations.ts, src/main/data/mvcc.ts, src/main/data/cas-blob-store.ts, src/main/ai/session/journal/event-log.ts, src/main/ai/session/journal/tool-journal.ts, src/main/ai/session/journal/checkpoints.ts, src/main/ai/session/journal/replay.ts, src/main/ai/session/runs.ts and src/main/desktop/lifecycle.ts. Add cards for ADR-002 journal-before-publication, ADR-007 MVCC/leases/CAS, and ADR-009 TLA+ models (DurableJournal.tla, CompactionTurnAdmission.tla, ApprovalSenderLifecycle.tla).
```

## 3. Trust boundaries and side-effect governance (`mico-system-context` & `mico-tool-execution`)

```text
Refine docs/diagrams/archify/mico-system-context.json (system context and trust boundaries) and docs/diagrams/archify/mico-tool-execution.json (tool execution, authorization and recovery) together so authority transitions stay consistent across both views.

Use lanes or regions for Renderer, Preload, Main host, Tool runtime and External side effects. Show named window.api, sender and schema gate, intent and fail-closed extension review (ToolInterceptors + hookTimeoutMs), permission policy, Lethal Trifecta guardrail (private workspace/memory read + untrusted external output escalates external write MCP tools to explicit approval), window-scoped approval, post-approval canonical target revalidation, journaled tool_ledger start, scrubbed environment, opt-in OS sandbox (Seatbelt / bwrap), settlement and replay.

Add separate paths for:
1. Skills catalog (catalog.db) → 6-rule skills/lint + 4-grade skills/trust (REJECT auto-disables model invocation) → Hybrid BM25 ranking.
2. Reviewed MCP catalog (catalog.db) → revision-pinned pooled connection → 60s warm-TTL fast-path for clean non-destructive calls vs forced full live catalog revalidation for destructive tools → outbound Presenter firewall redaction (presentMcpCallOutput).
3. Bi-temporal MVCC memory.db (0001_memory_mvcc_bitemporal) → anti-poisoning & evidence freshness check → immutable memory_versions with asOf() / rollback() and durable receipt.

Use dashed audit/replay edges and security edges for every authority transition. Keep external filesystem, shell, MCP and memory effects visually distinct.

Use these sources: src/preload/desktop-api.ts, src/main/ipc/define-channel.ts, src/main/ipc/renderer-sender-gate.ts, packages/coding-agent/src/tools/registry.ts, packages/coding-agent/src/tools/permissions.ts, packages/coding-agent/src/tools/mcp-tools.ts, packages/coding-agent/src/tools/execution/interceptors.ts, packages/coding-agent/src/tools/execution/batch.ts, packages/coding-agent/src/skills/lint.ts, packages/coding-agent/src/skills/trust.ts, packages/coding-agent/src/runtime/turn/context.ts, packages/coding-agent/src/runtime/session-runtime.ts, src/main/ai/session/approvals.ts, src/main/ai/mcp/servers.ts, src/main/ai/memory/memories.ts, src/main/data/memory/database.ts, and src/main/data/catalog/catalog-store.ts. Add cards for ADR-006 side-effect governance, ADR-007 bi-temporal MVCC storage, and ADR-009 TLA+ verification (McpCallRevalidation.tla, MemoryStoreMvcc.tla, ApprovalSenderLifecycle.tla).
```

## 4. Context assembly, hybrid retrieval and folding (`mico-context-assembly`)

```text
Refine docs/diagrams/archify/mico-context-assembly.json as a workflow for per-turn context assembly, zero-LLM pressure reduction, and on-demand observation recovery.

Show the 4-stage pressure pipeline without mutating durable history:
- Hybrid BM25 (hybrid-bm25.ts: negative-trigger splitting, CJK bigrams, typo tolerance, abstention) ranking skills (gated by skills/lint + skills/trust), MCP tools, and bi-temporal memory (TypeRetrieve hard_guardrail pinning).
- EMA token calibration ([0.6, 1.8]) and content-free 8-bucket breakdown (ContextTokenBreakdown) driving budget admission.
- Stage 1–2 observation shaping: 32 KiB ingest cap, smart-crusher (JSON), log-crusher (unified diffs, grep listings, command/test logs), and 2-turn hot window.
- Stage 3 zero-LLM snip (snipSupersededExplorations) and Stage 4 model-initiated FoldContext overlays (<= 2048-char gist, zero extra LLM call).
- CAS-backed ReadToolResult (ObservationBackingStore over artifact_handles + artifact_chunks_fts supporting FTS5 query, 1-based lineStart/lineEnd, regex, and UTF-16 offset paging) plus ReplayAnchors invalidating stale previous_response_id on prefix or tool drift.

Use these sources: packages/coding-agent/src/context/provider-input.ts, packages/coding-agent/src/context/context-estimator.ts, packages/coding-agent/src/context/smart-crusher.ts, packages/coding-agent/src/context/log-crusher.ts, packages/coding-agent/src/context/observations.ts, packages/coding-agent/src/context/replay-anchors.ts, packages/coding-agent/src/tools/fold-context-tool.ts, packages/coding-agent/src/tools/read-tool-result.ts, packages/coding-agent/src/search/hybrid-bm25.ts, packages/coding-agent/src/skills/lint.ts, packages/coding-agent/src/skills/trust.ts, packages/coding-agent/src/contracts/context-measurement.ts, and src/main/data/cas-blob-store.ts. Add cards for ADR-005 prefix-immutable context and ADR-008 hybrid retrieval & context folding.
```

## 5. Provider negotiation and normalized stream (`mico-ai-providers` & `mico-provider-stream`)

```text
Refine docs/diagrams/archify/mico-ai-providers.json and docs/diagrams/archify/mico-provider-stream.json without expanding the desktop overview.

Keep four protocol adapters (Anthropic Compatible, OpenAI Responses, OpenAI Compatible, Ollama Native NDJSON) and one normalized provider contract. Show provider selection → isolated feature negotiation (toolChoiceNone stripped before cacheControl/promptCacheKey) → at most three distinct attempts → 2xx-only remembered fallback → request serialization (with ReplayAnchors previous_response_id hygiene) → normalized stream parts + terminal finish guard → usage normalization feeding EMA calibration → replay projection. Include Chat Completions streamed tool-call fragments in mico-provider-stream as a focused drilldown, not as additional overview edges.

Label HTTP, SSE, NDJSON, tool-call assembly and replay normalization. Add a card explaining why negotiation is bounded, why provider-specific branches do not enter @mico/agent-core, and how ModelStepRetry.tla / RepeatedToolFailures.tla verify retry and failure-breaker bounds among the 12 TLA+ models.

Use these sources: packages/ai-providers/src/create-provider.ts, packages/ai-providers/src/provider-registry.ts, packages/ai-providers/src/transport/request-negotiator.ts, packages/ai-providers/src/adapters/, packages/ai-providers/src/streaming/, packages/ai-providers/src/replay/, and packages/coding-agent/src/context/replay-anchors.ts. Add cards for ADR-004 provider normalization and ADR-009 formal TLA+ verification.
```

## Acceptance checks

- Every diagram has a title, scope, legend, source provenance and repository revision.
- Every node has a responsibility and technology.
- Every relationship is directional and labelled.
- The overview contains one primary path and no more than 12 core components.
- Runtime diagrams include success, failure, cancellation and recovery branches where relevant.
- No stale diagram filenames (for example `mico-trust-boundaries`) or obsolete 2-DB storage descriptions remain.
- Generated HTML and SVG are regenerated together and pass `visual-check --require-provenance`.
- Existing drilldown links remain valid.
