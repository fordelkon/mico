# Context Assembly, Observation Lifecycle, Compaction, and Bi-Temporal Memory

[简体中文](context-and-memory.zh-CN.md) · [Architecture hub](README.md) · [Session runtime](session-runtime.md) · [Storage and durability](storage-and-durability.md) · [Tools, skills, and MCP](tools-skills-mcp.md) · [Formal verification](evaluation-and-verification.md#formal-verification-tla) · [ADR-005](../adr/005-prefix-immutable-context.md) · [ADR-008](../adr/008-hybrid-retrieval-and-context-folding.md)

This document is the canonical reference for how Mico frames prompts for KV-cache stability, estimates and calibrates input budgets, ages and folds tool observations without mutating durable journals, compacts history safely under cache-rebuild economics, ranks skills/MCP/memory with zero-dependency Hybrid BM25, stores bi-temporal MVCC memory with 6-state evidence verification, and fences task handoffs against workspace and memory drift.

```mermaid
flowchart TD
  R1["Ring-1 static prefix (System + AGENTS.md + L0 MCP/Skill maps)"] --> QC["Quarantined session-constraints (outside checkpoint wrapper)"]
  QC --> HIST["Turn history + step-1 latched dynamic refs + tail-latched scoped guidance"]
  HIST --> S1["Stage 1: 32 KiB ingest cap, forward dedup, idle-TTL sweep (5.5m / 55m)"]
  S1 --> S2["Stage 2: Sawtooth eviction (Phase 1 75% 5-pass, Phase 2 85% + Write archival)"]
  S2 --> S3["Stage 3: Zero-LLM snipSupersededExplorations (>=85% mid-turn / idle / over-budget)"]
  S3 --> S4["Stage 4: Model-initiated FoldContext overlays (persisted in context_folds)"]
  S4 --> ANCHOR["OpenAI Responses anchor hygiene + ResearchForkContext snapshot"]
  ANCHOR --> METER["Transient tail Runtime meter (>=60% step or >=70% budget)"]
  METER --> DISPATCH["Provider dispatch + EMA calibration (alpha 0.3, clamped 0.6..1.8)"]
  DISPATCH --> COMPACT["ROI-gated safe-cut compaction (hot-cache 128K -> cold JSONL 32K batches)"]
  MEM["Bi-temporal MVCC memory.db + FTS5 + 6-state evidence verification"] --> HIST
  PF["PlanFence RecordTaskProgress / ReadTaskProgress (files, symbols, git HEAD, memory revs)"] --> HIST
```

## Prompt Framing and Prefix Stability

Mico keeps Token 0 through `User1` byte-identical across turns and steps so provider prompt caches stay warm ([ADR-005](../adr/005-prefix-immutable-context.md)). Context assembly lives in [`system-prompt.ts`](../../packages/coding-agent/src/prompt/system-prompt.ts), [`agent-instructions.ts`](../../packages/coding-agent/src/prompt/agent-instructions.ts), [`project-guidance.ts`](../../packages/coding-agent/src/workspace/project-guidance.ts), [`provider-messages.ts`](../../packages/coding-agent/src/context/provider-messages.ts), [`optional-input.ts`](../../packages/coding-agent/src/context/optional-input.ts), and [`context.ts`](../../packages/coding-agent/src/runtime/turn/context.ts).

### System Prompt Presets

`buildSystemPrompt` supports three `PromptPreset` values (`'minimal' | 'frontier' | 'standard'`), plus priority-sorted extension `customSections`:

| Preset | Composition | Target use |
| --- | --- | --- |
| `'standard'` (default) | Identity/workspace, `EVIDENCE_POLICY`, `WORKING_METHOD_POLICY`, `RECOVERY_POLICY`, declared tool list, and conditional `MCP_POLICY`, `SKILLS_POLICY`, `MEMORY_POLICY` | General desktop and workspace coding runs |
| `'frontier'` | Compact runtime contract, workspace/JumpTable/meter guidance, and one-line declared tool snippets | Frontier models needing lower prompt overhead |
| `'minimal'` | Concise identity, declared tool snippets, and deduplicated minimal guidelines | Headless / constrained harnesses |

When `cacheRetention !== 'none'`, tool definitions remain pinned at Token 0 even on tool-disallowed steps by sending `toolChoice: 'none'` instead of removing `request.tools`.

### Ring-1 Static Workspace Context

Right after the `system` message and strictly before `history[0]` (`User1`), `captureTurnContext` places immutable Ring-1 attributed context via `buildAttributedContextMessages`:

- **Root project guidance** (`AGENTS.override.md` → `AGENTS.md` → `CLAUDE.md` in priority order): read through `readContainedGuidanceFile` (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, canonical workspace containment, TOCTOU path re-check). Hard ceiling is `64 KiB` (`MAX_INSTRUCTION_BYTES`); exceeding `32 KiB` (`RECOMMENDED_GUIDANCE_MAX_BYTES`) sets `ContextMeasurement.guidanceDiagnostics` (`rootBytes`, `recommendedMaxBytes`, `exceedsRecommendedBytes`) without leaking file contents. Always wrapped as `role: 'user'` attributed context (`Context for the current user request; does not replace that request.`), never `system`.
- **L0 `mcpServerMap`**: `buildL0McpServerMap` ([`mcp-tools.ts`](../../packages/coding-agent/src/tools/mcp-tools.ts)) formatted by `formatMcpServerMapContext` (`MAX_MCP_SERVER_MAP_BYTES = 1,536` bytes / 1.5 KiB). Transient MCP catalog failures are excluded from Ring-1 and placed in turn-local `dynamicExtras` so failures never bust the cached prefix.
- **L0 `SkillCatalog` domain map**: `skillDiscovery` ([`agent-instructions.ts`](../../packages/coding-agent/src/prompt/agent-instructions.ts)) calls `buildL0SkillDomainMap` ([`skills/snapshot.ts`](../../packages/coding-agent/src/skills/snapshot.ts)) within `MAX_CATALOG_BYTES = 4,096` bytes (4 KiB). When project descriptions alone exceed 4 KiB, it emits a compact fair water-filling cluster map within `MAX_L0_CLUSTER_BYTES = 1,024` bytes (1 KiB). Admitted into `staticExtras` at `prefixEnd` on Step 1 when budget allows.
- **Project references**: optional static host references (`getProjectReferences`) follow in `staticWorkspaceContext`.

### Session Constraints Quarantine

To prevent Governance Decay across compactions, active user constraints are never buried inside the `"Historical conversation checkpoint: ... may be incomplete or stale"` reference wrapper:

- `toProviderCheckpointContext` ([`provider-messages.ts`](../../packages/coding-agent/src/context/provider-messages.ts)) emits active constraints (supplied directly or parsed from `<pinned-constraints>`) in a separate `<session-constraints>` text part **outside** the historical checkpoint wrapper.
- Durable rows from `session_constraints` (see [Storage and durability](storage-and-durability.md)) are injected right after `staticExtras` and before conversation history as a dedicated `<session-constraints>` `user` message.

### Lazy Scoped Guidance and Step-1 Latched Dynamic References

- **Lazy subdirectory `AGENTS.md` and frontend `DESIGN.md`**: `FileActivity.observe` ([`file-activity.ts`](../../packages/coding-agent/src/workspace/file-activity.ts)) calls `loadScopedGuidanceForPath` on `Read`, `Write`, or `Edit`. Subdirectory `AGENTS.override.md` / `AGENTS.md` / `CLAUDE.md` files (excluding root) are capped at `16 KiB` (`MAX_SCOPED_GUIDANCE_BYTES`). Touching frontend extensions (`.tsx`, `.jsx`, `.css`, `.scss`, `.sass`, `.less`, `.vue`, `.svelte`) also extracts frontmatter and design-token sections from root and nearest subdirectory `DESIGN.md` capped at `4 KiB` (`MAX_DESIGN_GUIDANCE_BYTES`). Discovered entries deduplicate per session in `SessionTurnState.loadedScopedGuidanceKeys` and latch at `resolveSafeGuidanceSlot(history, history.length)` so they never split an `assistant` tool-call message from its paired `tool` result and never mutate earlier prefix indices (`0..k`).
- **Step-1 dynamic references at `turnContextEnd`**: `admitReferences` runs once per turn attempt at `boundary = turnContextEnd + contextMessages.length`. Spare-space admission allocates budget in priority order: (1) L0 skill catalog at `prefixEnd`, (2) PlanFence `handoff` at `turnStart`, (3) Hybrid BM25 skill suggestions (`MAX_SUGGESTION_BYTES = 2,048`, top 3 matches) inserted ahead of `handoff` via `unshift` when `toolsAllowed`. Recalled memory (`captureMemoryReference().forAttempt()`) freezes on first projection and filters out keys superseded by in-turn `RememberMemory`/`ForgetMemory` receipts ([`reference.ts`](../../packages/coding-agent/src/memory/reference.ts)).

### Transient Runtime Meter

`appendRuntimeMeter` ([`optional-input.ts`](../../packages/coding-agent/src/context/optional-input.ts)) appends a single transient `[Runtime meter: ...]` `user` message at the tail of the outgoing request **after** capturing `ReplayAnchors` and `ResearchForkContext` so it is never persisted to history and never leaks into forked research workers:

| Threshold | Constant | Behavior |
| --- | --- | --- |
| `step / maxSteps >= 60%` | `RUNTIME_METER_STEP_RATIO = 0.6` | Emits meter with step progress, elapsed duration, estimated/budget tokens, cache hit %, and unverified modified file count |
| `estimated / budget >= 70%` | `RUNTIME_METER_BUDGET_RATIO = 0.7` | Emits meter (suppressed on cold Step 1 with no assistant/tool history so cold prefix matches cache-sharing summary) |
| `estimated / budget >= 75%` | `RUNTIME_METER_FOLD_HINT_RATIO = 0.75` | Adds gentle `FoldContext` hint for completed exploration spans |
| `estimated / budget >= 90%` | `RUNTIME_METER_STRONG_FOLD_RATIO = 0.9` | Adds strong recommendation to call `FoldContext` or compact |

## Input Budget and Calibration

Budget calculation, approximate token estimation, provider-reported EMA calibration, and waterfall attribution are defined in [`context-budget.ts`](../../packages/coding-agent/src/contracts/context-budget.ts), [`context-measurement.ts`](../../packages/coding-agent/src/contracts/context-measurement.ts), [`model-profile.ts`](../../packages/coding-agent/src/models/model-profile.ts), [`context-estimator.ts`](../../packages/coding-agent/src/context/context-estimator.ts), and [`admission.ts`](../../packages/coding-agent/src/runtime/turn/admission.ts).

### Input Budget Formula

`resolveModelInputLimit(contextWindow, reserveTokens)` computes the model's usable input budget:

```text
reserve = maxTokens (if finite and >= 0)
          else min(16_384, ceil(contextWindow / 4))
modelInputLimit = max(1, contextWindow - reserve)
```

- **Small-window protection**: capping the default reserve at one quarter of `contextWindow` prevents `DEFAULT_COMPACTION_RESERVE_TOKENS = 16,384` from starving small models. For an `8,192`-token context window with no explicit `maxTokens`, the default reserve is `2,048` (`ceil(8192 / 4)`), leaving `6,144` input tokens.
- **Desktop fallback and host ceiling**: when a compactor is attached and `contextWindow` is unknown, admission falls back to `DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS = 48,000`. When `contextWindow` is known, `modelInputBudget` replaces the fallback, or narrows an explicit host budget via `Math.min(explicitBudget, available)` without ever raising it.
- **Opt-out**: passing `applicationInputBudgetTokens: false` disables application-enforced input budgeting (also the default for standalone executors without a compactor).

### Heuristic Estimator and EMA Calibration

- **Versioned Unicode heuristic** (`policyId: 'unicode-heuristic-v1'`): `estimateTextTokens(text)` counts ASCII (`<= 0x7f`) and non-ASCII (`> 0x7f`) Unicode code points as `Math.ceil(ascii / 4 + nonAscii)`. It measures application-visible projection only (never claiming exact provider wire tokenization). Tool JSON schemas are traversed iteratively up to `MAX_SCHEMA_NODES = 100,000` (`schemaTruncated: true` on overflow), reporting per-tool counts when `tools.length <= 128`.
- **Provider-reported EMA calibration**: after each model step, [`executor.ts`](../../packages/coding-agent/src/runtime/turn/executor.ts) unconditionally calls `context.recordStepUsage(usage)`, which sums `inputTokens + cachedInputTokens + cacheWriteTokens` and updates `SessionTurnState.usageCalibration` via `updateTokenCalibration`:
  - `observedRatio = clamp(reportedInputTokens / estimatedInputTokens, 0.6, 1.8)`
  - First sample sets `factor = observedRatio`; subsequent samples apply `factor = clamp(prev * (1 - alpha) + observedRatio * alpha, 0.6, 1.8)` with `alpha = 0.3` (`DEFAULT_TOKEN_CALIBRATION_ALPHA`, clamped to `[0.05, 1]`).
  - Also records `cacheHitRate = cachedInputTokens / totalInputTokens` and resets `lastReclaimedObservationTokens` to `0` against the fresh watermark.

### Additive 8-Bucket Token Breakdown

`ContextTokenBreakdownSchema` attributes every estimated input token across 8 disjoint buckets without exposing message payloads over IPC:

| Bucket | Attributed content |
| --- | --- |
| `systemAndTools` | `system` messages plus all declared tool names, descriptions, and input schemas |
| `workspaceGuidance` | Root/scoped `AGENTS.md`, `DESIGN.md`, guidance diagnostics, workspace snapshots |
| `skillsAndMcpCatalog` | L0 skill/MCP maps, skill discovery suggestions, invoked skill instructions |
| `recalledMemory` | Recalled memory JSONL summaries and PlanFence historical task handoffs |
| `compactionCheckpoint` | Historical conversation checkpoint messages (optional; omitted when `0`) |
| `conversationText` | Genuine user/assistant conversation text, runtime meter, verification nudges |
| `toolObservations` | `tool-call` / `tool-result` names, arguments, and outputs |
| `reasoning` | Assistant `reasoning` message parts |

Both `applyCalibrationToMeasurement` (when scaling by `calibrationFactor`) and `addContextMeasurementBucket` (when splicing optional references or snipping observations) update buckets and total atomically so `sum(breakdown) === estimatedInputTokens` always holds.

## Observations, Crushing, and Folding

Mico keeps raw tool outputs durable off-prompt while progressively compressing the working projection in RAM ([`observations.ts`](../../packages/coding-agent/src/context/observations.ts), [`provider-input.ts`](../../packages/coding-agent/src/context/provider-input.ts), [`smart-crusher.ts`](../../packages/coding-agent/src/context/smart-crusher.ts), [`log-crusher.ts`](../../packages/coding-agent/src/context/log-crusher.ts), [`fold-context-tool.ts`](../../packages/coding-agent/src/tools/fold-context-tool.ts), [`read-tool-result.ts`](../../packages/coding-agent/src/tools/read-tool-result.ts)).

### Durable CAS Backing Store and Handles

- `TurnObservations` wraps a session-scoped `ObservationBackingStore` implemented by `ArtifactHandleStore` + `CasBlobStore` ([`cas-blob-store.ts`](../../src/main/data/cas-blob-store.ts)): `blobs` (SHA-256 deduplicated, gzip-compressed above `2 KiB`), `artifact_handles`, `artifact_chunks` (~4 KiB line-aligned slices), and `artifact_chunks_fts` (FTS5 `unicode61`).
- Every indexed observation receives a deterministic 24-hex handle (`sha256(utf16le).slice(0, 24)`).
- `INDEXABLE_OBSERVATIONS` covers `Read`, `Glob`, `Grep`, `Bash`, `RunToolProgram`, and `CallMcpTool` (spilled post-redaction payloads via `storeExternal`), **including `isError: true` logs** (`kind: 'tool_error'`) so failing test/build logs remain recoverable via `ReadToolResult` and can be crushed safely.
- `ReadToolResult` recovers archived observations in four read-only modes: UTF-16 `offset`/`limit`/`find` paging (`MAX_PAGE_CHARS = 4,096`), 1-based `lineStart`/`lineEnd` slicing (`MAX_LINE_SPAN = 400`), `regex` line matching (`MAX_REGEX_MATCHES = 50`, `MAX_REGEX_OUTPUT_CHARS = 16,384`), and FTS5 `query` search across session artifacts (`MAX_SEARCH_LIMIT = 20`).

### 4-Stage Context Pressure Pipeline

`prepareTurnInput` projects tool history without mutating durable journal rows:

| Stage | Trigger | Mechanism and thresholds |
| --- | --- | --- |
| **Stage 1: Ingest, Dedup, and Idle-TTL Sweep** | Every step (`projectToolHistory`) | Deterministic `32 KiB` ingest cap (`INGEST_OBSERVATION_BYTES`); forward-only duplicate collapse for handles `> 512 B` down to `128 B` (`MIN_OBSERVATION_PREVIEW_BYTES`); 2-step hot window (`HOT_WINDOW_STEPS = 2`) protecting `10–32 KiB` observations (`HOT_OBSERVATION_MIN_BYTES = 10 KiB`). Warm steps never rewrite aged observations in place; once provider cache TTL expires (`SHORT_CACHE_TTL_MS = 5.5m`, `LONG_CACHE_TTL_MS = 55m`), aged non-newest observations (`ageSteps >= 2`) collapse to `512 B` and aged settled `Write`/`Edit` inputs (`> 512 B`) archive. |
| **Stage 2: Sawtooth Eviction and Write Archival** | `estimatedInputTokens > budget` (`fitObservations`) | **Phase 1** sweeps non-newest observations down to `75%` of budget (`SAWTOOTH_EVICTION_TARGET_RATIO = 0.75`) in 5 strict priority passes: `cold` → `cold_error` → `hot_small` → `hot_large` → `hot_error`. **Phase 2** chronologically binary-searches remaining observations down to `85%` of budget (`PHASE2_SAWTOOTH_TARGET_RATIO = 0.85`, floor `128 B`, non-errors before newest-batch errors). If still over budget, `observations.archiveWrites` replaces settled `Write`/`Edit` arguments with `{ file_path, archivedArguments: "ReadToolResult handle=<24-hex>" }` and re-projects to spend reclaimed space on recent evidence. |
| **Stage 3: Zero-LLM Snip** | `idleTtlExpired`, over-budget, or mid-turn at `>= 85%` ([`executor.ts`](../../packages/coding-agent/src/runtime/turn/executor.ts) → `enableMidTurnSnip()`) | `snipSupersededExplorations` collapses older completed non-error `Read`/`Glob`/`Grep` outputs superseded by a later `Write`/`Edit`, re-read, or repeated search into a 1-line receipt carrying the CAS handle, monotonically latched via `latchSnip`. |
| **Stage 4: Model-Initiated `FoldContext`** | Model calls `FoldContext` | Accepts `spanKey` (`<= 128` chars), `gist` (`<= 2,048` chars), and optional `coveredToolCallIds` (`<= 128` IDs); persists active fold overlays in `context_folds` ([`migrations.ts`](../../src/main/data/sessions/migrations.ts)) without altering durable history. Projected via `applyMessageRangeFolds` (keeping assistant/tool pairs intact) or call-ID matching while indexing raw outputs for `ReadToolResult`. |

### Deterministic Crusher Chain

When `shortenToolResult` reduces an observation to `budget` bytes (after specialized JSON-safe previews `pagePreview`, `searchPreview`, and `researchPreview`), it executes a zero-LLM deterministic chain:

1. **Structured JSON (`crushStructuredJsonObservation`, `>= 64 B`)**: tries 6 progressive `CRUSH_PROFILES` preserving valid JSON syntax, object keys, scalar values, high-entropy identifiers (`<= 96` chars: UUIDs, hex hashes, paths/URLs, error codes, or Shannon entropy `>= 3.2` bits/char), and array boundaries (first `3` + last `1`), embedding `ReadToolResult handle=<id>` on lossy reduction and falling back to a compact valid-JSON envelope.
2. **Logs, Diffs, and Grep (`crushLogOrDiffObservation`, `>= 128 B`, `>= 4` lines)**: classifies input into `unified-diff` (file/hunk/conflict headers + changed lines), `grep-listing` (per-file count header + progressive per-file caps `5 -> 3 -> 2 -> 1`), or `command-log` (exit header + collapsed passing/info line count banner + verbatim causal error block `<= 24` lines + summary tail from the last `28` lines). Every kept source line is verified verbatim against `text.includes(line)`.
3. **UTF-8 Head/Tail Fallback**: surrogate- and UTF-8-boundary-safe slicing biased `25%` head / `75%` tail for `Bash` (preserving trailing test assertions and exit errors) and `75%` head / `25%` tail for all other tools.

### Anchor Hygiene, Monotonic Latches, and Scroll Retention

- **OpenAI Responses anchor hygiene**: `finalizeHistory` ([`provider-input.ts`](../../packages/coding-agent/src/context/provider-input.ts)) and `ReplayAnchors.reconcile` ([`replay-anchors.ts`](../../packages/coding-agent/src/context/replay-anchors.ts)) strip `replay` (`previous_response_id`) only when an earlier prefix message was retroactively shrunk, snipped, folded, archived, or diverged in tool/message digest, recording the invalidated ID (`MAX_INVALIDATED_RESPONSE_IDS = 2,048`). Deterministic ingest caps, forward-only dedup, and already-latched projections preserve anchors.
- **Monotonic latches**: `TurnObservations` bounds `#latchedBudgets`, `#latchedSnips`, `#archivedWrites`, `#appliedFoldKeys`, and `#firstSeenSteps` at `2,048` entries each, keyed by deterministic content identity (`toolCallId:handle[#occurrence]`) so compacted items never re-inflate across clones or warm replays.
- **Scroll retention across compaction**: on checkpoint commit, `resetSessionTurnState` ([`session-runtime.ts`](../../packages/coding-agent/src/runtime/session-runtime.ts)) calls `observations.pruneRetaining(retainedHandles, 16, checkpointEventId)`, clearing transient step latches while keeping up to `16` `<eviction-landmarks>` handles warm in RAM and pinning them in `artifact_handles.pinned_checkpoint_id`.

## Compaction and Knowledge Triage

Compaction converts completed history into a bounded, validated continuation checkpoint without splitting tool exchanges or losing active prohibitions ([`cut-point.ts`](../../packages/coding-agent/src/context/compaction/cut-point.ts), [`summarizer.ts`](../../packages/coding-agent/src/context/compaction/summarizer.ts), [`summary-input.ts`](../../packages/coding-agent/src/context/compaction/summary-input.ts), [`compactor.ts`](../../packages/coding-agent/src/runtime/compaction/compactor.ts), [`automatic.ts`](../../packages/coding-agent/src/runtime/compaction/automatic.ts), [`summary-instructions.ts`](../../packages/coding-agent/src/prompt/summary-instructions.ts)). For session lease and commit protocols, see [Session runtime](session-runtime.md) and [Formal verification](evaluation-and-verification.md#formal-verification-tla).

### Safe Cut Points and Retained Tail Turn

- **Cut-point safety (`findSafeCutPoint`)**: `isValidCutPoint` forbids starting `toKeep` on a `role: 'tool'` message (walking forward, then backward if trailing tool results leave no forward boundary) so assistant tool calls and tool results are never split. Cutting on an `assistant` message mid-turn marks `isSplitTurn: true` and separates `turnPrefix` from earlier `toSummarize`.
- **8,000-token retained tail turn**: `SessionCompactor.selectSource` prefers summarizing through the prior completed turn boundary (`beforeSequence`) and keeping the latest completed turn intact when the tail is `<= MAX_RETAINED_TURN_TOKENS` (`8,000` tokens) and `canRetainTail` verifies `projected + ceil(maxSummaryChars / 3) <= budget`.

### 5-Class TypeCompact Triage and Deterministic Sections

`extractTypedConstraints` classifies genuine user-authored statements into five priority tiers:

`constraint (5) > procedural (4) > preference (3) > belief (2) > episodic (1)`

- **Interrogative filtering**: `isInterrogativeClause` drops clauses ending in `?`/`？` or starting with EN/CJK question prefixes so diagnostic questions never become pinned constraints.
- **Source isolation and anti-spoofing**: reads only genuine `role: 'user'` turns plus verified `Historical conversation checkpoint:` / `<session-constraints>` replay messages; skips attributed/synthetic user blocks; strips fenced code blocks and raw `<pinned-constraints>` / `<session-constraints>` tags; validates `correction:` / `更正:` statements with `unsafeKnowledgeReason`.
- **Priority non-FIFO trimming**: within `MAX_PINNED_CONSTRAINTS = 12`, `MAX_PINNED_CONSTRAINT_CHARS = 1,600`, and `MAX_SINGLE_CONSTRAINT_CHARS = 240`, `trimTypedConstraintsByPriority` evicts the oldest item from the **lowest-priority** class first so hard `constraint` rules are never FIFO-evicted by later procedural or soft notes.
- **Deterministic structural XML blocks**:
  - `<pinned-constraints>`: carried from `constraint` and `procedural` tiers plus active `session_constraints` rows.
  - `<read-files>` / `<modified-files>`: extracted from non-error `Read`/`Write`/`Edit` tool calls (modified paths removed from read list).
  - `<eviction-landmarks>` (`<= 16` items, `220` chars/item): indexes archived write args, `>= 4 KiB` tool outputs, failures, searches, and `[handle=<24-hex>]` pointers for post-compaction `ReadToolResult` recovery.
  - `<verified-dead-ends>` (`<= 8` items, `220` chars/item): indexes confirmed tool errors and non-zero `Bash` exit failures so disproven approaches are not retried.
  - Prior XML sections are carried forward strictly from verified `Historical conversation checkpoint:` payloads, never from arbitrary prose or tool output.

### Protocol-Aware Cache-Rebuild ROI Gate and Circuit Breaker

Auto-compaction (`compactPendingContext` → `shouldTriggerCompaction`) weighs KV-cache rebuild cost against projected token savings before rewriting a warm prefix:

| Provider / `cacheRetention` | `resolveCacheWriteReadRatio` | Basis |
| --- | --- | --- |
| `anthropic-compatible` (`short` / default) | `12.5` | `1.25x` write / `0.1x` read |
| `anthropic-compatible` (`long`) | `20.0` | `2.0x` write / `0.1x` read |
| `openai-responses` / `openai-compatible` | `2.0` | `1.0x` write / `0.5x` read |
| `ollama` / `'none'` / unknown | `1.0` | No cache write premium |

- **Tail guard**: `evaluateCompactionEconomics` returns `worthCompacting: false` (`tail_of_run`) when `remainingSteps <= 2` (`MIN_COMPACTION_ROI_REMAINING_STEPS = 2`).
- **Break-even rule.** When the remaining step budget is known, soft compaction requires `remainingSteps * estimatedEvictedTokens >= cacheWriteReadRatio * estimatedPostCompactPrefixTokens`. Estimate savings from the eligible prefix after subtracting its replacement summary. The fixed prompt, previous checkpoint and retained tail consume capacity but contribute no projected savings. The durable runtime previews the same complete-turn boundary it rechecks under the compaction lease. The headless runner checks replay bindings on the current branch, skips a checkpoint with no fresh history and honors explicit tail retention under soft pressure. Manual compaction still accepts a custom rewrite. This estimate covers cache rebuilding. Measure actual summary generation separately.
- **Reclaimed observation deduction**: `effectiveTokens = max(estimatedTokens, max(0, lastReportedInputTokens - reclaimedObservationTokens))` prevents stale provider watermarks from triggering compaction after Stage 1–3 pruning already freed headroom.
- **Hard window override**: whenever `effectiveTokens > windowLimit`, compaction triggers regardless of negative cache ROI.
- **3-failure circuit breaker**: `SessionCompactor` tracks consecutive automatic compaction failures per session (`MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES = 3`, bounded map of `1,024` sessions). When open, auto-compaction pauses and falls back to observation pruning until a manual `/compact` succeeds or the session resets.

### Summary Generation, Priority Assembly, Validation, and Durable Merge

The [cold batch planner](../../packages/coding-agent/src/context/compaction/summary-input.ts) checks the 8 MiB source limit before crediting any reduction. In complete records it can represent consecutive identical assistant sentences or tool output lines as ordered literals and `{ text, count }` runs. For large successful results with identical tool name and output, later records can refer to the first complete result by one-based JSONL record number and call ID. Each call keeps its own identity. References are local to one batch and rebuilt on retries. Split records use the original content and UTF-16 offsets. These encodings leave user messages, tool arguments, durable history and the warm prefix untouched.

[Identifier corrections](../../packages/coding-agent/src/context/compaction/identifier-corrections.ts) apply to explicit user corrections of a recognized field and short identifier. The summarizer masks superseded declarations in its input copy before either path starts and checks the generated prose between batches. A correction for one field cannot authorize a global replacement in paths, tool results or pending operations. Original messages and stored records remain available. Free-form or ambiguous corrections still require model interpretation.

`generateCompactionSummary` ([`summarizer.ts`](../../packages/coding-agent/src/context/compaction/summarizer.ts)) uses two execution paths under `DEFAULT_MAX_SUMMARY_CHARS = 20,000`:

1. **Hot-cache fast path**: when `hotCacheContext` is present (same model, no custom instructions, `cacheRetention !== 'none'`), appends a text-only compaction instruction (`toolChoice: 'none'`) onto the live prefix if serialized size `<= 1 MiB` (`MAX_HOT_CACHE_INPUT_BYTES`) and tokens `<= min(128,000, modelInputBudget)` (`DEFAULT_HOT_CACHE_MAX_INPUT_TOKENS`). Strips `<analysis>` scratchpads and unwraps `<summary>`.
2. **Cold JSONL fallback**: on hot-cache miss or recoverable overflow/rejection, `SummaryInputPlan` ([`summary-input.ts`](../../packages/coding-agent/src/context/compaction/summary-input.ts), `8 MiB` total source cap `MAX_SUMMARY_SOURCE_BYTES`, `1 MiB` per-request cap `MAX_SUMMARY_INPUT_BYTES`) streams sequential JSONL batches within `min(32,000, modelInputBudget)` tokens (`SUMMARY_INPUT_BUDGET_TOKENS`), keeping tool-call exchanges together and fragmenting oversized parts with UTF-16 offsets. Retries `context_overflow` up to `4` times (`MAX_OVERFLOW_RETRIES`) by halving only evidence tokens, capped at `64` requests (`MAX_SUMMARY_REQUESTS`).

- **Priority assembly (`assembleBoundedCompactionSummary`)**: reserves budget inside `maxSummaryChars` in strict order: (1) `<pinned-constraints>`, (2) `<read-files>` / `<modified-files>` (degrading to `<modified-files>` only if tight), (3) newest `<verified-dead-ends>`, (4) newest `<eviction-landmarks>`, (5) remaining budget for model prose, with a convergence guard clamping prose to `floor(sourceChars * 0.9)` if the model expands `>= 4,000`-char evidence.
- **Deterministic validation and repair**: `validateCompactionSummary` checks 5 violation classes — `empty_summary`, `missing_constraint`, `missing_modified_file`, `false_pass_claim` (contradicting unresolved failed verification commands from `extractUnresolvedFailedChecks`), and `unknown_file_path` (when `knownPaths` is supplied). On `false_pass_claim`, `scrubFalsePassClaims` deterministically removes offending clauses, appends an explicit unresolved-failure notice, re-assembles, and re-validates; remaining fatal violations reject the summary via `TextGenerationRejected` without altering history.
- **Durable constraint merge**: `SessionCompactor` merges active `constraint` rows from `session_constraints` with prior `<pinned-constraints>` before summarizing, verifies source digest and execution profile remained unchanged prior to `acceptContextCheckpoint`, and persists newly extracted `constraint` items back into `session_constraints`.

## Hybrid BM25 Retrieval

[`hybrid-bm25.ts`](../../packages/coding-agent/src/search/hybrid-bm25.ts) implements a single zero-dependency multilingual retrieval engine shared by `SearchSkills`, `SearchMcpTools`, prompt skill shortlisting (`skillDiscovery.suggest`), and aligned with memory recall/search (see [Tools, skills, and MCP](tools-skills-mcp.md) and [ADR-008](../adr/008-hybrid-retrieval-and-context-folding.md)).

### Tokenization and Typo Tolerance

- **Normalization and identifier splitting**: `NFKC` normalization splits `_`, `-`, `.`, `camelCase`, `PascalCase`, and acronym boundaries (`HTTPServer` → `http`, `server`).
- **Multilingual indexing**: deterministic English suffix stemmer (`stemEnglishToken`, preserving `PROTECTED_STEM_TOKENS`) plus overlapping CJK Han bigrams (`extractHanBigrams`; single Han characters stay intact).
- **20-token technical 2-char allowlist (`TECH_TWO_CHAR_ALLOWLIST`)**: retains `ui`, `db`, `ci`, `cd`, `go`, `pr`, `ts`, `js`, `k8s`, `s3`, `ip`, `os`, `ai`, `ml`, `qa`, `sh`, `py`, `rb`, `rs`, `io` (all other non-digit tokens require length `>= 3`).
- **Asymmetric narrow query stripping**: `tokenizeQuery` removes English stopwords (`ENGLISH_QUERY_STOPWORDS`) and Chinese filler/question phrases (`CHINESE_QUERY_STOPWORD_PATTERN`, matched longest-first before bigramming), falling back to full tokenization if a query contains only stopwords.
- **1-edit Damerau-Levenshtein typo tolerance**: O(n) `damerauLevenshteinAtMostOne` matches 1 substitution, insertion, deletion, or adjacent transposition for ASCII alphanumeric tokens of length `>= 5` (`FUZZY_MIN_TOKEN_LENGTH = 5`, weighted `0.75x`).

### Dual-Column Negative-Trigger Exclusion and Evidence-First Abstention

Descriptions are split by `splitNegativeClauses` into positive applicability text, negative exclusion text (EN/ZH markers such as `do not use`, `not for`, `excludes:`, `不适用于`, `不要用于`), and `siblingHints` (`use X instead`, `改用 X`). `negOnlyCounts` indexes only tokens absent from positive fields so shared domain terms never self-penalize.

Each candidate is scored with Okapi BM25 (`k1 = 1.2`, `b = 0.75`, default field weights `name: 3.0`, `identifiers: 2.0`, `description: 1.0`):

```text
score = BM25_pos * proximity + exactIdBoost - lambda * BM25_negOnly
```

- `lambda = 1.5` (`DEFAULT_NEGATIVE_PENALTY_LAMBDA`).
- `proximity = 1.25` (`PROXIMITY_BOOST_MULTIPLIER`) when `>= 2` matched positive terms co-occur within `40` characters (`PROXIMITY_WINDOW_CHARS`); `1.0` otherwise.
- `exactIdBoost = 12` on exact `name`, `id`, or `$name` match; `4` on single-token prefix (`>= 3` chars).
- Default `matchPolicy: 'all-preferred'` prefers candidates matching every query term when available.
- **Evidence-first abstention (`HybridBm25Result`)**: returns `abstained` (no results or `topScore < 0.15`), `corpusMissing` (zero query terms exist in corpus), `unmatchedTerms`, and `disambiguationHints` (sibling slugs from triggered negative clauses) so the agent stops retrying queries on absent topics or switches directly to the suggested sibling tool/skill.

## Bi-Temporal MVCC Memory

Persistent cross-session memory lives in the main process inside SQLite `memory.db` ([`database.ts`](../../src/main/data/memory/database.ts), [`migrations.ts`](../../src/main/data/memory/migrations.ts), [`memories.ts`](../../src/main/ai/memory/memories.ts), [`recall.ts`](../../src/main/ai/memory/recall.ts), [`evidence.ts`](../../src/main/ai/memory/evidence.ts), [`schema.ts`](../../src/main/ai/memory/schema.ts), [`safety.ts`](../../src/main/ai/memory/safety.ts), [`memory-tools.ts`](../../packages/coding-agent/src/tools/memory-tools.ts)).

### MVCC Schema, Snapshot Isolation, and Time Travel

- **Database hardening**: WAL mode, `busy_timeout = 5000`, `mmap_size = 0`, POSIX `0o600` permissions on `memory.db`, `-wal`, and `-shm`. Active records are capped at `MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE = 10,000` (`4 KiB` max content, `16 KiB` max `SearchMemory` response).
- **Tables**: `memory_meta` (recall settings), `memory_commits` (monotonic `commit_seq`), `memory_entries` (active/deleted head & recall counters), `memory_versions` (immutable bi-temporal rows carrying `valid_from_at`, `valid_to_at`, `recorded_at`, `commit_seq`, `superseded_by_ver`, `superseded_commit_seq`), `memory_evidence`, `memory_tombstones`, `memory_relations`, `memory_fts` (FTS5 `unicode61 remove_diacritics 2`), and `memory_recall_log`.
- **Turn snapshot isolation + Read-Your-Own-Writes**: `openContext()` pins `snapshotCommitSeq` for the turn and records its own writes in `ownCommitSeqs`, isolating concurrent turns while making in-turn saves and deletions immediately visible.
- **Auditable time travel**: `getVersionHistory()` returns ascending revisions for a key; `asOf(commitSeq)` reconstructs active memory state at any commit; `rollback(scope, projectId, key, targetRevision)` non-destructively appends a new version copying the target revision's payload and evidence and clears any tombstone.

### Write Governance, Anti-Poisoning, and Anti-Spoofing

- **Anti-poisoning (`assertSafeMemoryWrite` → `unsafeKnowledgeReason`)**: inspects `key`, `summary`, `content`, `conditions`, `exceptions`, and `sourceQuote` ([`knowledge-safety.ts`](../../packages/coding-agent/src/contracts/knowledge-safety.ts)). Rejects zero-width/bidi control characters, secrets (Anthropic/OpenAI/GitHub/AWS keys, PEM private keys, Bearer tokens), EN/ZH prompt-injection or control tags (`<pinned-constraints>`, `<system>`, `忽略以上指令`, `覆盖系统提示`, `绕过审批`), and piped shell execution (`curl`/`wget ... | sh`).
- **Anti-spoofing and taint isolation**: `MemoryToolRememberInputSchema` ([`memory/schema.ts`](../../packages/coding-agent/src/memory/schema.ts)) strictly omits `provenance` and `taintLevel`. `openContext().remember()` authoritatively stamps `sourceKind: 'assistant'` and the turn's `taintLevel` (UI `manage()` stamps `'user'`/`'clean'`). Once a session ingests untrusted open-world MCP output (`sessionState.untrustedExternalIngested`), `taintLevel: 'untrusted_context'` blocks any write with `enforcement: 'hard_guardrail'`.
- **CAS, tombstones, and sibling sweep**: writes enforce optimistic `expectedRevision` matching. `ForgetMemory` writes a `memory_tombstones` row with a normalized `rejected_fingerprint` (preventing blind re-creation of the forgotten conclusion unless text changes or `verificationState: 'verified'` is provided) and sweeps `memory_fts` plus exact content SHA-256 to report up to `5` (`MAX_SIBLING_SWEEP_KEYS`) `relatedActiveKeys` (matching fingerprint, `>= 2` overlapping distinctive terms, or Jaccard `>= 0.45`).

### Asymmetric FTS5 Prefilter, TypeRetrieve Slots, and `taskPhase` Routing

- **Asymmetric FTS5 prefilter**: when active records in bound scopes exceed `FTS_PREFILTER_THRESHOLD = 64`, `#search` prefilters via `memory_fts MATCH ... LIMIT 64` (wide indexed stems + CJK bigrams vs. narrow stopword-stripped queries with 3-char typo wildcards, always unioning exact key matches) before running exact BM25 + 40-char `1.25x` proximity + 1-edit fuzzy (`0.85x`) + drift-penalty ranking (`changed`/`unresolved`: `0.5x`, `missing`: `0.2x`).
- **TypeRetrieve 4-slot prompt budget**: `formatRecallSummaries` serializes JSONL summaries (escaping `<` as `\u003c`) within `MAX_MEMORY_PREFERENCES_BYTES = 8 KiB`:
  - **Slot 0**: Pinned `constraint` / `hard_guardrail` in a dedicated `2,560 B` (`2.5 KiB`, `MAX_SLOT0_GUARDRAIL_BYTES`) slice that preferences or topics cannot crowd out.
  - **Slot 1**: Explicitly named keys (`exactTopics`).
  - **Slot 2** reserves `1,536 B` for waiting Slot 3 topics, then backfills unused room with preferences and policies. During a topic lookup, the prompt retains up to six background `soft_style` preferences per repeated wording and trust context. Standalone numbers may vary unless the request mentions them. Named keys, relevant preferences, conditions, exceptions and evidence bypass this sampling. Topic-free recall and `SearchMemory` retain their existing budgets.
  - **Slot 3**: BM25 + proximity topics (`procedural`, `belief`, and `episodic` when permitted).
- **Deterministic `taskPhase` routing**: `classifyTaskPhase` ([`runtime/turn/context.ts`](../../packages/coding-agent/src/runtime/turn/context.ts)) routes recall into three phases:
  - `focused_execution`: suppresses `episodic` records and non-file-bound `belief` records.
  - `verification`: excludes `episodic` and unmentioned `soft_style` preferences, admits `rejected` dead-ends, and boosts `constraint`, `procedural`, and `rejected` records by `1.35x` (`VERIFICATION_PHASE_BOOST`).
  - `planning_or_qa`: runs full TypeRetrieve across all classes.

### 6-State Evidence Verification and Pre-Edit Path-Bound Hints

`verifyMemoryEvidence` ([`evidence.ts`](../../src/main/ai/memory/evidence.ts)) verifies workspace-contained project evidence (`<= 1 MiB`) into six severity-ordered states:

| `driftState` | Condition | Ranking / auto-recall impact |
| --- | --- | --- |
| `unverified` | No active workspace `cwd` available | `1.0x` |
| `fresh` | Whole-file SHA-256 matches, or symbol `snippetSha256` / comment-and-whitespace-stripped `normalizedTokenSha` matches | `1.0x` (formatting/comment edits stay `fresh`) |
| `moved` | Named symbol missing, but exactly `1` top-level symbol in the file matches `normalizedTokenSha` or `>= 0.92` multiset token Jaccard (`MOVED_TOKEN_JACCARD_THRESHOLD`) | `1.0x`; populates `resolvedFilePath`, `resolvedSymbol`, and `(code moved: ...)` banner |
| `changed` | File changed or same-name symbol's token hash changed | `0.5x` ranking penalty + `[Stale memory: ...]` banner |
| `unresolved` | `>= 2` ambiguous moved symbol candidates match | `0.5x` ranking penalty + `[Stale memory: ...]` banner |
| `missing` | File deleted/outside root, or `0` symbol candidates found | `0.2x` in search; omitted from auto-recall unless pinned/guardrail or explicitly named |

- **Path-bound hints.** [Turn context](../../packages/coding-agent/src/runtime/turn/context.ts) consults up to three drift-checked project candidates on Read and as an Edit/Write fallback. Each session surfaces a path once. At most two escaped hints of 1 KiB each carry the key, revision and trust markers. Changed, missing or ambiguous evidence gets a warning in place of the old rule.

### Memory sources and review

- **Save.** User preferences apply across projects. Project rules stay in one workspace. When you approve a memory, Mico links it to the original user message and checks any proposed quote against that message.
- **Recall.** Each turn receives relevant summaries with their conditions and exceptions. If a priority rule is too long, Mico points the model to the full record. [SearchMemory](../../packages/coding-agent/src/tools/memory-tools.ts) omits the stored quote and chat identifiers.
- **Review.** In **Settings → Memory**, edit a record and choose **View original message** to see a redacted excerpt when the source is accessible. Restoring a version preserves later history. Forgetting a record removes it from future recall and leaves past chats intact.

## PlanFence Task Handoff

PlanFence v2 binds structured task checkpoints to workspace files, top-level symbols, Git `HEAD`, and live memory revisions so resumed turns never execute stale plans blindly ([`task-progress.ts`](../../packages/coding-agent/src/contracts/task-progress.ts), [`task-progress-tool.ts`](../../packages/coding-agent/src/tools/task-progress-tool.ts), [`tool-journal.ts`](../../src/main/ai/session/journal/tool-journal.ts), [`event-log.ts`](../../src/main/ai/session/journal/event-log.ts)).

- **Tools and durable storage**: `RecordTaskProgress` (serialized, non-concurrent) and `ReadTaskProgress` (read-only). `TaskProgressSchema` bounds `goal`, `completed` (`<= 12`), `next` (`<= 12`), `blockers` (`<= 6`), `dependencies` (`<= 16`), `memoryDependencies` (`<= 16`), and optional `gitHead` (`<= 128`). Each non-error settlement updates `working_tasks` (marking prior `active` rows `'superseded'` and inserting the new `'active'` row) while `tool_ledger` + `blobs` stores the complete digest-verified JSON payload including dependencies.
- **Zero-subprocess dependency stamping (`snapshotTaskDependencies`)**: merges explicit `file` and `file#symbol` dependencies with up to `16` file paths inferred from notes, enforces canonical workspace containment, hashes files `<= 1 MiB` (`sha256`, `size`, `mtimeMs`, plus symbol `snippetSha256` via `extractSymbolSourceBlock`), records `size`/`mtimeMs` for `> 1 MiB` files so drift detection survives restarts, and reads `.git/HEAD` (resolving contained `ref:` files to commit SHAs) without spawning `git`.
- **Memory revision fencing**: `TaskMemoryDependency` (`{ scope, key, revision }`) is verified via `checkTaskMemoryDependencies` → `memory.checkRevisions()` against live `memory_entries.current_revision` and `status`, catching both updated revisions and deleted keys.
- **Sync fast check vs. async full check**:
  - `findStaleTaskDependencies` runs synchronously during turn acceptance (`prepareHandoff`) using `statSync` + `realpathSync.native` only (zero main-thread `readFileSync`).
  - `findStaleTaskDependenciesAsync` + `checkTaskMemoryDependencies` run asynchronously via `node:fs/promises` (full SHA-256, symbol `snippetSha256` ignoring unrelated edits elsewhere in the file, `.git/HEAD` movement, and live memory revisions) inside `ReadTaskProgress` (emitting `staleDependencies`, `staleMemoryDependencies`, and `currencyWarning`) and in parallel during turn acceptance (queuing a `[Derivation currency warning: ...]` notice for the next step when drift is found).
- **Spare-space handoff reminder and superseding rules**:
  - `prepareHandoff` builds an optional `recalledMemory` reminder only when `progress.next.length || progress.blockers.length` is non-empty; `admitReferences` injects it on Step 1 only when spare room fits within `applicationInputBudgetTokens`.
  - Pre-checkpoint automatic reminders are retired when: (1) an applied steering message (`turn_steering.status = 'applied'`, `applied_seq > settled_seq`) supersedes the handoff; (2) a newer settled `RecordTaskProgress` (`settled_seq > coveredThrough`) replaces it (explicit `ReadTaskProgress()` still returns the latest saved handoff); or (3) `needsHandoff` sees a post-checkpoint user message (`index >= boundary`) or a settled `RecordTaskProgress` / `ReadTaskProgress` tool result already in history.
