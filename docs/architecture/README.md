# Mico Architecture Hub

[简体中文](README.zh-CN.md) · [Project README](../../README.md) · [Design Principles](../design.md) · [ADRs](../adr/README.md)

Mico separates environment-neutral agent packages from a durable Electron desktop host backed by four WAL-mode SQLite databases and verified by 12 executable TLA+ state models. Every subsystem fact has **one canonical home** ([copy and documentation rules](../contributing.md)); start here to navigate directly to the authoritative specification for any layer.

```mermaid
flowchart TD
  Host["Desktop Host (Electron Main, Preload Bridge, React Renderer, Typed IPC)"]
  Storage["4-DB SQLite WAL Storage (sessions.db, memory.db, catalog.db, providers.db, MVCC + CAS + FTS5)"]
  Coding["L2-L4 Coding Agent (@mico/coding-agent: Tools, Skills, MCP, Context, Folding, Compaction, Harnesses)"]
  Core["L1 Agent Core (@mico/agent-core: Policy-Free Model Loop, Retries, Failure Guards, TextGeneration)"]
  Providers["L0 AI Providers (@mico/ai-providers: Zero-SDK HTTP/SSE/NDJSON Adapters, Replay Normalization)"]
  Formal["Verification Layer (12 TLA+ Models, Offline/Live Context Probes, Paired A/B Evals)"]

  Host --> Storage
  Host --> Coding
  Coding --> Core
  Core --> Providers
  Formal -. "verifies concurrency, safety & budgets" .-> Host
  Formal -. "verifies leases, journals & MVCC" .-> Storage
  Formal -. "verifies queues, trees & compaction" .-> Coding
  Formal -. "verifies retries & failure stops" .-> Core
```

## Architecture Layer Map

All eight subsystem specifications live in this directory in English and Simplified Chinese.

| Specification | Scope & Key Mechanisms | Key Entry Sections |
| --- | --- | --- |
| [Layered Harness](layered-harness.md) ([中文](layered-harness.zh-CN.md)) | Progressive L0–L5 harness spectrum, source map, code walkthroughs, seam ownership, Pi v1.10.0 comparison, and Phase A/B/C evolution | [Where to change behavior](layered-harness.md#where-to-change-behavior) · [Architecture view assessment](layered-harness.md#architecture-view-assessment) |
| [Session Runtime](session-runtime.md) ([中文](session-runtime.zh-CN.md)) | End-to-end desktop coding session narrative from composer dispatch through steering, follow-ups, skills, tools, approval, MCP, compaction, recovery, and run inspection | [Change direction](session-runtime.md#2-change-direction-during-a-reply) · [MCP setup and limits](session-runtime.md#mcp) · [Streaming, retries and recovery](session-runtime.md#9-streaming-retries-and-recovery) |
| [Storage and Durability](storage-and-durability.md) ([中文](storage-and-durability.zh-CN.md)) | Hardened `SqliteDatabase` engine, 4 WAL databases (`sessions.db`, `memory.db`, `catalog.db`, `providers.db`), SHA-256 `CasBlobStore` & 24-hex `ArtifactHandleStore` (FTS5 chunks), `MvccClock` & fenced `SessionLeaseManager`, 8-state `tool_ledger` & explicit crash reconciliation | [Four SQLite Databases](storage-and-durability.md#four-sqlite-databases) · [CAS Blob Store](storage-and-durability.md#cas-blob-store-and-artifact-handles) · [8-State Tool Ledger](storage-and-durability.md#8-state-tool-ledger-and-explicit-crash-reconciliation) |
| [Context and Memory](context-and-memory.md) ([中文](context-and-memory.zh-CN.md)) | Ring-1 prefix stability & constraints quarantine, 8-bucket breakdown & EMA calibration, 4-stage observation crushing/snipping/`FoldContext`, 5-class TypeCompact & ROI-gated compaction, `hybrid-bm25`, bi-temporal MVCC memory & 6-state evidence verification, PlanFence v2 handoffs | [Prompt Framing](context-and-memory.md#prompt-framing-and-prefix-stability) · [Observations and Folding](context-and-memory.md#observations-crushing-and-folding) · [Compaction](context-and-memory.md#compaction-and-knowledge-triage) · [Bi-Temporal MVCC Memory](context-and-memory.md#bi-temporal-mvcc-memory) |
| [Tools, Skills, and MCP](tools-skills-mcp.md) ([中文](tools-skills-mcp.zh-CN.md)) | Workspace tools, profiles, interceptors, OS sandbox, 29-ext JumpTable outline; skills discovery, static `lint`, `trust` grading, L0 domain map & `SaveSkill`; MCP dual-protocol transport, connection pooling, 60 s warm-TTL revalidation, Presenter firewall, SERF errors & `McpAnnotationGate`; Lethal Trifecta guardrail | [Workspace Tools](tools-skills-mcp.md#workspace-tools-and-sandbox) · [Skills Discovery, Lint, and Trust](tools-skills-mcp.md#skills-discovery-lint-and-trust) · [MCP Catalog and Revalidation](tools-skills-mcp.md#mcp-catalog-and-revalidation) · [Lethal Trifecta](tools-skills-mcp.md#lethal-trifecta-guardrail) |
| [Desktop Host](desktop-host.md) ([中文](desktop-host.zh-CN.md)) | Ordered Electron startup & shutdown drain, schema-validated IPC & `RendererSenderGate`, `Models` & `ProviderDatabase`/autosave reconciliation, `Workspaces` catalog, renderer chat transport, composer drafts, 8-bucket `/context` report, follow-ups, live steering, diagnostics & single-source `ThemeState` | [Process Lifecycle and IPC](desktop-host.md#process-lifecycle-and-ipc) · [Models and Provider Library](desktop-host.md#models-and-provider-library) · [Renderer Chat and Composer](desktop-host.md#renderer-chat-and-composer) · [Follow-Ups, Steering, and Diagnostics](desktop-host.md#follow-ups-steering-and-diagnostics) |
| [Provider Protocols](provider-protocols.md) ([中文](provider-protocols.zh-CN.md)) | L0 zero-SDK HTTP/SSE/NDJSON protocol contracts (`openai-responses`, `openai-compatible`, `anthropic-compatible`, `ollama`), tool-transport JSON walkthroughs, cross-provider replay normalization, prompt caching, single-feature negotiation, testing & deterministic faux provider | [Supported providers](provider-protocols.md#supported-providers) · [Cross-provider replay](provider-protocols.md#cross-provider-replay-and-prompt-caching) · [Tool transport](provider-protocols.md#tool-transport) · [Deterministic faux provider](provider-protocols.md#deterministic-faux-provider) |
| [Evaluation and Verification](evaluation-and-verification.md) ([中文](evaluation-and-verification.zh-CN.md)) | All 12 TLA+ formal models (`pnpm verify:tla`), 5-layer evaluation stack (ETCSOVG disclosure, Episode Bundles/Cassettes, tri-state TAP grading, `AgentProbe` fault injection, 8-rule SARIF `harness-lint`, $S = d \cdot q$ attribution, `--diff`/CIG ledger, fail-closed `meta-gate`), zero-cost `subsystem-offline` & 26-scenario `negative-control`, 5 default + 2 opt-in live context probes, and 26-scenario paired A/B harness evaluations & baselines | [Formal Verification (TLA+)](evaluation-and-verification.md#formal-verification-tla) · [Offline context evaluation](evaluation-and-verification.md#offline-context-evaluation) · [Live context evaluation](evaluation-and-verification.md#live-context-evaluation) · [Five-Layer Evaluation Architecture](evaluation-and-verification.md#five-layer-evaluation-architecture) |

## Canonical Home Lookup

Follow [one canonical home per fact](../contributing.md) when reading or updating documentation:

| If you need to know... | Read |
| --- | --- |
| Process boundaries, 9-owner import lint matrix, or review principles | [Design Principles](../design.md) |
| Which file implements a desktop or agent behavior | [Layered Harness — Where to change behavior](layered-harness.md#where-to-change-behavior) |
| How one desktop coding turn runs from input to settled run | [Session Runtime](session-runtime.md) |
| SQLite tables, WAL pragmas, CAS blobs, MVCC clock, leases, or 8-state `tool_ledger` | [Storage and Durability](storage-and-durability.md) |
| Prompt caching prefix, 8-bucket `/context` tokens, crushing, `FoldContext`, TypeCompact, or PlanFence v2 | [Context and Memory](context-and-memory.md) |
| Bi-temporal `memory.db`, FTS5 recall slots, taint isolation, or 6-state evidence drift | [Context and Memory — Bi-Temporal MVCC Memory](context-and-memory.md#bi-temporal-mvcc-memory) |
| Built-in tool profiles, OS sandboxing, 29-ext symbol outline, skills `lint`/`trust`, or Lethal Trifecta | [Tools, Skills, and MCP](tools-skills-mcp.md) |
| MCP server limits, dual-protocol pooling, 60 s revalidation, Presenter firewall, or SERF errors | [Tools, Skills, and MCP — MCP Catalog](tools-skills-mcp.md#mcp-catalog-and-revalidation) · [Session Runtime — MCP](session-runtime.md#mcp) |
| Electron startup/shutdown drain, IPC contracts, `RendererSenderGate`, composer drafts, or `/context` UI | [Desktop Host](desktop-host.md) |
| HTTP/SSE/NDJSON adapters, replay anchors, tool-call JSON wire payloads, or faux provider testing | [Provider Protocols](provider-protocols.md) |
| Any of the 12 TLA+ formal specs, `pnpm verify:tla`, offline/live evals, or paired A/B results | [Evaluation and Verification](evaluation-and-verification.md) |
| Why a hard-to-reverse boundary or invariant was chosen | [ADR Index](../adr/README.md) |

## Architecture Decision Records

Concise decision records with source and commit evidence live in [`docs/adr/`](../adr/README.md):

| ADR | Decision | Primary Views |
| --- | --- | --- |
| [ADR-001](../adr/001-typed-ipc-boundary.md) | Schema-driven IPC as the sole renderer-to-main boundary | [Desktop Host](desktop-host.md) |
| [ADR-002](../adr/002-durable-journal-replay.md) | Persist intent and settlements for replayable turns | [Storage and Durability](storage-and-durability.md) · [Session Runtime](session-runtime.md) |
| [ADR-003](../adr/003-layered-agent-host.md) | Separate environment-neutral agent packages from the durable desktop host | [Layered Harness](layered-harness.md) |
| [ADR-004](../adr/004-provider-normalization.md) | Normalize provider protocols behind bounded negotiation | [Provider Protocols](provider-protocols.md) |
| [ADR-005](../adr/005-prefix-immutable-context.md) | Keep a stable context prefix and compact only at safe checkpoints | [Context and Memory](context-and-memory.md) · [Session Runtime](session-runtime.md) |
| [ADR-006](../adr/006-side-effect-governance.md) | Gate external side effects with host-owned approval and revalidation | [Tools, Skills, and MCP](tools-skills-mcp.md) · [Desktop Host](desktop-host.md) |
| [ADR-007](../adr/007-sqlite-mvcc-cas-storage.md) | Back sessions, memory, providers, and catalogs with MVCC SQLite and CAS blobs | [Storage and Durability](storage-and-durability.md) |
| [ADR-008](../adr/008-hybrid-retrieval-and-context-folding.md) | Combine hybrid BM25 retrieval with non-destructive context folding | [Context and Memory](context-and-memory.md) · [Tools, Skills, and MCP](tools-skills-mcp.md) |
| [ADR-009](../adr/009-formal-tla-protocol-verification.md) | Colocate executable TLA+ protocol models beside owners and verify them in CI | [Evaluation and Verification](evaluation-and-verification.md) |

## Diagrams and Package Guides

- **Interactive explorer**: [Harness Explorer](../diagrams/harness-explorer.html) (5 layered views, EN/中文 toggle, clickable path traces to source).
- **Archify visual maps**: Nine bilingual interactive HTML/SVG diagrams in [`docs/diagrams/`](../diagrams/) — start with [Desktop Architecture](../diagrams/mico-architecture.html), [Context and Approval](../diagrams/mico-context-assembly.html), and [Durable Turn and Recovery](../diagrams/mico-durability-recovery.html), or see the full index in [Architecture view assessment](layered-harness.md#architecture-view-assessment).
- **Workspace packages**:
  - [`@mico/ai-providers`](../../packages/ai-providers/README.md) ([中文](../../packages/ai-providers/README.zh-CN.md)) — Level-0 provider adapters, discovery, and stream normalization.
  - [`@mico/agent-core`](../../packages/agent-core/README.md) ([中文](../../packages/agent-core/README.zh-CN.md)) — Level-1 policy-free model loop, controller, and bounded text generation.
  - [`@mico/coding-agent`](../../packages/coding-agent/README.md) ([中文](../../packages/coding-agent/README.zh-CN.md)) — Level-2 to Level-5 coding harnesses, workspace tools, extensions, context pipeline, and `@mico/coding-agent/contracts`.
  - [`@mico/ui`](../../packages/ui/README.md) — Shared React UI primitives and composites decoupled from Electron and renderer stores.
