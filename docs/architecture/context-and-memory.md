# Context Assembly, Observation Lifecycle, Compaction, and Bi-Temporal Memory

[简体中文](context-and-memory.zh-CN.md) · [Architecture hub](README.md) · [Session runtime](session-runtime.md) · [Storage and durability](storage-and-durability.md) · [Tools, skills, and MCP](tools-skills-mcp.md) · [Formal verification](evaluation-and-verification.md#formal-verification-tla) · [ADR-005](../adr/005-prefix-immutable-context.md) · [ADR-008](../adr/008-hybrid-retrieval-and-context-folding.md)

**Which budget stopped the request?** [Admission](../../packages/coding-agent/src/runtime/turn/admission.ts) can reject pending input before a new run exists. Later, the [step budget gate](../../packages/coding-agent/src/runtime/step/budget-gate.ts) checks the projected input before sending it. If a large tool result pushes a later step over budget, inspect the [run journal](storage-and-durability.md) before repeating the operation. The earlier call may already have changed files.

[![Why did a request stop before reaching the model?](../diagrams/mico-context-assembly.svg)](../diagrams/mico-context-assembly.html)

| Question | Inspect |
| --- | --- |
| What was available at the start of the turn? | [`captureTurnContext`](../../packages/coding-agent/src/runtime/turn/capture.ts) → [`prepareRing1Prefix`](../../packages/coding-agent/src/runtime/step/ring-assembly.ts) |
| Why did a reference fit or get skipped? | [`admitOptionalReferences`](../../packages/coding-agent/src/runtime/step/optional-references.ts) → [`prepareStep`](../../packages/coding-agent/src/runtime/step/preparer.ts) |
| What was shortened and where did the cache prefix change? | [Projection recorder](../../packages/coding-agent/src/runtime/step/projection-snapshot.ts) → [block comparison](../../packages/coding-agent/src/context/diagnostics/projection-diff.ts) → [desktop queries](../../src/main/ai/session/observability/projections/queries.ts) |
| Why did a memory rank or disappear? | [Snapshot](../../src/main/ai/memory/recall/context-snapshot.ts) → [shared ranking](../../packages/coding-agent/src/knowledge/memory/recall/ranking.ts) → [explicit search](../../packages/coding-agent/src/knowledge/memory/recall/search.ts) or [automatic recall](../../packages/coding-agent/src/knowledge/memory/recall/selection.ts) |

## Prompt Framing and Prefix Stability

The [system prompt](../../packages/coding-agent/src/context/prompt/system-prompt.ts) supports `standard`, `frontier` and `minimal` presets, custom sections and host overrides. The [builder](../../packages/coding-agent/src/context/assembly/context-builder.ts) tags each message with its origin, layer and accounting bucket while enforcing 1:1 alignment across messages, entries, measurement, traces, and raw token estimates. With cache retention enabled, a step that disallows tools can retain the definitions and send `toolChoice: 'none'`. Cache reuse depends on the provider and the actual prefix.

### Ring-1 Static Workspace Context

1. The system message comes first. [Project guidance](../../packages/coding-agent/src/workspace/project-guidance.ts) looks for `AGENTS.override.md`, `AGENTS.md` and `CLAUDE.md` in order. The selected root file becomes attributed user context. The loader checks real paths and file identity. The root limit is 64 KiB, with a size diagnostic above 32 KiB.
2. [MCP metadata](../../packages/coding-agent/src/tools/mcp/server-map.ts) and optional project references follow in the static workspace context. The [skill catalog](../../packages/coding-agent/src/runtime/step/skill-discovery.ts) competes for spare budget at the end of this prefix. Transient catalog errors stay in the current turn.
3. Active branch constraints appear before history in a separate `<session-constraints>` user message. [Checkpoint replay](../../packages/coding-agent/src/context/assembly/provider-messages.ts) keeps pinned constraints outside the historical summary wrapper. Recognized corrections are compared within the same branch, scope, priority and field.
4. [Memory references](../../packages/coding-agent/src/runtime/step/memory-reference.ts) freeze for the attempt. Successful in-turn saves and deletions supersede matching recalled entries. The first step allocates optional space to the catalog, then a pending task handoff, then skill matches. Admitted matches appear before the handoff in the message list. Explicit skill invocation suppresses suggestions.
5. [File activity](../../packages/coding-agent/src/workspace/file-activity.ts) discovers scoped guidance on `Read`, `Write` and `Edit`. Subdirectory instructions have a 16 KiB limit. Frontend paths can also load selected `DESIGN.md` sections up to 4 KiB. New guidance stays at a safe insertion point after paired tool results.

### Transient Runtime Meter

[Step metering](../../packages/coding-agent/src/runtime/step/metering.ts) (`buildRuntimeMeter`) builds a transient tail message admitted via [`ContextBuilder.tryAdmit`](../../packages/coding-agent/src/context/assembly/context-builder.ts), capturing the subagent fork first. The meter can appear at 60% of steps, 70% of input or cost, 30% remaining time, or when verification is due. A cold first step without assistant or tool history suppresses input pressure alone. With `FoldContext` enabled, pressure can surface completed exploration spans and their keys.

## Input Budget and Calibration

Budget calculation, approximate token estimation, provider-reported EMA calibration, and waterfall attribution are defined in [`context/budget.ts`](../../packages/protocol/src/context/budget.ts), [`context/measurement.schema.ts`](../../packages/protocol/src/context/measurement.schema.ts), [`model-profile.ts`](../../packages/coding-agent/src/runtime/session/model-profile.ts), [`estimator.ts`](../../packages/coding-agent/src/context/budget/estimator.ts), [`calibration.ts`](../../packages/coding-agent/src/context/budget/calibration.ts), and [`admission.ts`](../../packages/coding-agent/src/runtime/turn/admission.ts).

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

The estimator approximates text as `ceil(ASCII / 4 + non-ASCII)` using Unicode code points. When the provider reports input usage, step metering adds input, cached input and cache-write tokens and updates a session-level exponential moving average. The observed ratio is clamped to 0.6–1.8 with default weight 0.3. New usage resets the amount reclaimed since the previous report.

### Additive 8-Bucket Token Breakdown

The eight fields in `ContextTokenBreakdownSchema` carry estimated counts only. Step projection details have a [separate contract](../../packages/protocol/src/context/projection.ts).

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

A tool result can have a retained copy, a shorter model-facing preview and a separate display representation. [`TurnObservations`](../../packages/coding-agent/src/context/observations/projection-state.ts) indexes `Read`, `Glob`, `Grep`, `Bash`, `RunCode` and `CallMcpTool` per [`INDEXABLE_OBSERVATIONS`](../../packages/coding-agent/src/ports/tool-capabilities.ts), including error logs. With a [durable backing store](storage-and-durability.md#cas-blob-store-and-artifact-handles), [`ReadToolResult`](../../packages/coding-agent/src/tools/context/read-tool-result.ts) can recover retained text after restart. Bytes discarded by an upstream cap or redaction are unavailable.

[`prepareTurnInput`](../../packages/coding-agent/src/context/pipeline/prepare-turn-input.ts) projects accepted history into a provider request across a 4-pass working-view pipeline without mutating durable session history (recording trace transform enums `'fold_context'`, `'superseded_snip'`, `'sawtooth_phase1'`, and `'sawtooth_phase2'`):

1. **Ingest, Call-ID Folds & Idle-TTL** ([`ingest-projection.ts`](../../packages/coding-agent/src/context/pipeline/ingest-projection.ts), [`folding.ts`](../../packages/coding-agent/src/context/pipeline/folding.ts)): caps indexed observations at 32 KiB, collapses later duplicates, projects active call-ID [`FoldContext`](../../packages/coding-agent/src/tools/context/fold-context-tool.ts) overlays (`gist` plus a known span key or explicit call IDs; unknown keys without IDs return available spans; trace enum `'fold_context'`) while keeping assistant/tool pairing and the journal intact, and shortens older evidence after cache expiry (5.5 and 55 minutes for short and long idle thresholds). [Shortening](../../packages/coding-agent/src/context/pipeline/rendering/tool-shortener.ts) tries specialized previews, [structured JSON](../../packages/coding-agent/src/context/pipeline/rendering/smart-crusher.ts) and [log or diff reduction](../../packages/coding-agent/src/context/pipeline/rendering/log-crusher.ts) before a UTF-8-safe head/tail fallback; Bash favors the tail to preserve failures.
2. **Superseded Snip** ([`snip.ts`](../../packages/coding-agent/src/context/pipeline/snip.ts)) runs once on explicit request, cache expiry or budget pressure. It replaces superseded reads and searches with receipts (`'superseded_snip'`). Search options, including pagination and filters, must match. Handles and replay decisions refer to the original retained result even when ingest shortened it. Token savings are measured against the current preview.
3. **Budget Eviction & Write Archival** ([`prepare-turn-input.ts`](../../packages/coding-agent/src/context/pipeline/prepare-turn-input.ts)) protects fold summaries and snip receipts. If the request remains over budget, [sawtooth eviction](../../packages/coding-agent/src/context/pipeline/eviction.ts) reduces other results, targeting 75% and then 85% of budget (`'sawtooth_phase1'` and `'sawtooth_phase2'`). If needed, [write archival](../../packages/coding-agent/src/context/pipeline/write-archival.ts) replaces successful write arguments with handles and remeasures the request without rebuilding tool results.
4. **Responses Anchor Hygiene** ([`prepare-turn-input.ts`](../../packages/coding-agent/src/context/pipeline/prepare-turn-input.ts), [`replay-anchors.ts`](../../packages/coding-agent/src/context/replay-anchors.ts)): `ReplayAnchors` (sole owner of invalidated Responses `responseId` anchors) invalidates incompatible Responses continuation IDs whenever earlier projected content changes. [Session reset](../../packages/coding-agent/src/runtime/session/runtime.ts) clears transient projection state on compaction and can retain up to 16 landmark handles.

### RunCode and worker context

The [system prompt](../../packages/coding-agent/src/context/prompt/system-prompt.ts) receives the [Code Mode loadout](tools-skills-mcp.md#runcode) and the available MCP and agent capabilities. Nested reads send memory hints through a [separate channel](../../packages/coding-agent/src/runtime/tools/memory-hints.ts) so the program can consume structured results directly. [Foldable spans](../../packages/coding-agent/src/context/pipeline/folding.ts) exclude `RunCode` results marked `mutatedWorkspace`. The projection recorder can report RPCs, replays, blocks and estimated token savings in `pipeline.wireNotes`.

[Subagent compaction](../../packages/coding-agent/src/agents/orchestration/policies/compaction.ts) runs independently. By default it can summarize when the worker exceeds 85% of its input budget with at least three steps left. It preserves leading system messages and keeps recent tool exchanges paired. Two consecutive failures suppress further attempts.

## Compaction and Knowledge Triage

The [compactor](../../packages/coding-agent/src/runtime/compaction/compactor.ts) turns eligible history into a bounded summary. [Automatic admission](../../packages/coding-agent/src/runtime/compaction/automatic.ts) chooses when to attempt it. For desktop commit requirements see [storage and recovery](storage-and-durability.md#session-journal-and-tool-ledger).

### Safe Cut Points and Retained Tail Turn

- [`findSafeCutPoint`](../../packages/coding-agent/src/context/compaction/cut-point.ts) never starts the retained suffix with a tool result. It searches forward, then back if only results remain. A cut within a turn returns its prefix separately.
- By default, `SessionCompactor.selectSource` tries to retain the latest completed turn when it fits within 8,000 estimated tokens and the remaining budget can also fit the summary.

The [mid-turn compaction controller](../../packages/coding-agent/src/runtime/compaction/mid-turn.ts) can attempt one mid-turn summary before another step when projected input still exceeds budget, tool history exists and no tool outcomes are unsettled. It first tries retaining a recent suffix, then preserving trailing user steering while summarizing settled steps. The runtime rechecks tool state before commit. A durable checkpoint advances only through a newly covered completed boundary. If input still exceeds budget, dispatch stops.

### 5-Class TypeCompact Triage and Deterministic Sections

[`extractTypedConstraints`](../../packages/coding-agent/src/context/compaction/constraint-triage.ts) classifies genuine user-authored statements into five priority tiers:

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

Automatic compaction compares projected savings with the cost of rebuilding a warm prefix. These ratios are runtime estimates. Actual provider charges can differ.

| Provider / `cacheRetention` | `resolveCacheWriteReadRatio` | Basis |
| --- | --- | --- |
| `anthropic-compatible` (`short` / default) | `12.5` | `1.25x` write / `0.1x` read |
| `anthropic-compatible` (`long`) | `20.0` | `2.0x` write / `0.1x` read |
| `openai-responses` / `openai-compatible` | `2.0` | `1.0x` write / `0.5x` read |
| `ollama` / `'none'` / unknown | `1.0` | No cache write premium |

- **Tail guard**: `evaluateCompactionEconomics` returns `worthCompacting: false` (`tail_of_run`) when `remainingSteps <= 2` (`MIN_COMPACTION_ROI_REMAINING_STEPS = 2`).
- For a known remaining step budget, [soft compaction](../../packages/coding-agent/src/context/compaction/economics.ts) requires `remainingSteps * estimatedEvictedTokens >= cacheWriteReadRatio * estimatedPostCompactPrefixTokens`. Only the eligible history minus its replacement summary counts as savings. The fixed prefix and retained suffix still consume space.
- Use `effectiveTokens = max(estimatedTokens, max(0, lastReportedInputTokens - reclaimedObservationTokens))` to account for space freed since the last provider report.
- If `effectiveTokens > windowLimit`, a negative cache estimate alone cannot prevent a compaction attempt. Source availability, policy and the circuit breaker still apply.
- **3-failure circuit breaker**: `SessionCompactor` tracks consecutive automatic compaction failures per session (`MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES = 3`, bounded map of `1,024` sessions). When open, auto-compaction pauses and falls back to observation pruning until a manual `/compact` succeeds or the session resets.

### Summary Generation, Priority Assembly, Validation, and Durable Merge

The [cold batch planner](../../packages/coding-agent/src/context/compaction/summary-input-plan.ts) checks the 8 MiB source limit before crediting any reduction. In complete records it can represent consecutive identical assistant sentences or tool output lines as ordered literals and `{ text, count }` runs. For large successful results with identical tool name and output, later records can refer to the first complete result by one-based JSONL record number and call ID. Each call keeps its own identity. References are local to one batch and rebuilt on retries. Split records use the original content and UTF-16 offsets. These encodings leave user messages, tool arguments, durable history and the warm prefix untouched.

[Identifier corrections](../../packages/coding-agent/src/context/compaction/identifier-corrections.ts) apply to explicit user corrections of a recognized field and short identifier. The summarizer masks superseded declarations in its input copy before either path starts and checks the generated prose between batches. A correction for one field cannot authorize a global replacement in paths, tool results or pending operations. Original messages and stored records remain available. Free-form or ambiguous corrections still require model interpretation.

`generateCompactionSummary` ([`summarizer.ts`](../../packages/coding-agent/src/context/compaction/summarizer.ts)) uses two execution paths under `DEFAULT_MAX_SUMMARY_CHARS = 20,000`:

1. **Hot-cache fast path**: when `hotCacheContext` is present (same model, no custom instructions, `cacheRetention !== 'none'`), appends a text-only compaction instruction (`toolChoice: 'none'`) onto the live prefix if serialized size `<= 1 MiB` (`MAX_HOT_CACHE_INPUT_BYTES`) and tokens `<= min(128,000, modelInputBudget)` (`DEFAULT_HOT_CACHE_MAX_INPUT_TOKENS`). Strips `<analysis>` scratchpads and unwraps `<summary>`.
2. **Cold JSONL fallback**: on hot-cache miss or recoverable overflow/rejection, `SummaryInputPlan` ([`summary-input-plan.ts`](../../packages/coding-agent/src/context/compaction/summary-input-plan.ts), `8 MiB` total source cap `MAX_SUMMARY_SOURCE_BYTES`; per-request `1 MiB` envelope cap `MAX_SUMMARY_INPUT_BYTES` in [`summary-envelope.ts`](../../packages/coding-agent/src/context/compaction/summary-envelope.ts)) streams sequential JSONL batches within `min(32,000, modelInputBudget)` tokens (`SUMMARY_INPUT_BUDGET_TOKENS`), keeping tool-call exchanges together and fragmenting oversized parts with UTF-16 offsets. Retries `context_overflow` up to `4` times (`MAX_OVERFLOW_RETRIES`) by halving only evidence tokens, capped at `64` requests (`MAX_SUMMARY_REQUESTS`).

- **Priority assembly (`assembleBoundedCompactionSummary`)**: reserves budget inside `maxSummaryChars` in strict order: (1) `<pinned-constraints>`, (2) newest `<checkpoint-facts>`, (3) `<read-files>` / `<modified-files>` (degrading to `<modified-files>` only if tight), (4) newest `<verified-dead-ends>`, (5) newest `<eviction-landmarks>`, (6) remaining budget for model prose, with a convergence guard clamping prose to `floor(sourceChars * 0.9)` if the model expands `>= 4,000`-char evidence.
- **Deterministic validation and repair**: by construction, `stripAllStructuralTags` strips any model-emitted reserved XML sections (defending against fabricated `<read-files>` / `<modified-files>` or forged metadata) before `assembleBoundedCompactionSummary` deterministically re-injects verified sections extracted from tool history. `validateCompactionSummary` then checks **4 violation classes** — `empty_summary`, `missing_constraint`, `missing_modified_file`, and `false_pass_claim` (contradicting unresolved failed verification commands from `extractUnresolvedFailedChecks`). On `false_pass_claim`, `scrubFalsePassClaims` deterministically removes offending clauses, appends an explicit unresolved-failure notice, re-assembles, and re-validates; remaining fatal violations reject the summary via `TextGenerationRejected` without altering history.
- The compactor rechecks the source and model profile. After acceptance, saving newly extracted constraints is best effort and is skipped for untrusted sessions. Compaction preserves the [session taint flags](tools-skills-mcp.md#lethal-trifecta-guardrail).

## Hybrid BM25 Retrieval

The [hybrid ranker](../../packages/coding-agent/src/knowledge/search/hybrid-bm25.ts) powers skill suggestions, `SearchSkills` and `SearchMcpTools`. It splits identifiers, normalizes Unicode, stems English words and indexes adjacent Han characters, sharing low-level text normalization, Han extraction, one-edit fuzzy matching, BM25 and proximity primitives in [`text-primitives.ts`](../../packages/coding-agent/src/knowledge/search/text-primitives.ts) with the [memory ranker](../../packages/coding-agent/src/knowledge/memory/recall/ranking.ts). Exact identifiers and nearby positive terms gain weight. Exclusions penalize terms found only in the negative field. A one-edit fallback applies to sufficiently long ASCII terms. `abstained` indicates weak or absent evidence, `corpusMissing` indicates no matching terms in the corpus, and `disambiguationHints` can point to a sibling entry.

## Bi-Temporal MVCC Memory

[`@mico/protocol`](../../packages/protocol/src/knowledge/memory.ts) defines memory types, limits and classification rules. [`@mico/protocol/schemas`](../../packages/protocol/src/knowledge/memory.schema.ts) validates inputs. `resolveMemoryPolicy` fills missing `knowledgeClass` and `enforcement` from `category`, then accounts for pinning and rejection when determining recall priority and group. Prompt projection, Settings preview and context diagnostics share `MemoryRecallSummarySchema`. Diagnostics use the same `resolveMemoryPolicy` and count only explicit `driftState` values. The [memory module](../../packages/coding-agent/src/knowledge/memory/) handles write governance, evidence verification, ranking, packing and prompt projection, while [step memory references](../../packages/coding-agent/src/runtime/step/memory-reference.ts) manage per-attempt freezing. Desktop adapters use [`@mico/coding-agent/knowledge`](../../packages/coding-agent/src/knowledge.ts) without loading the turn runtime.

[`Memories`](../../src/main/ai/memory/memories.ts) owns the [SQLite store](../../src/main/data/memory/migrations.ts) and desktop Settings IPC ([`manage-dispatcher.ts`](../../src/main/ai/memory/ipc/manage-dispatcher.ts), [`ipc-mappers.ts`](../../src/main/ai/memory/ipc/mappers.ts)). [Version queries](../../src/main/ai/memory/store/repository.ts) distinguish when a fact holds from when the host recorded it. The [turn snapshot](../../src/main/ai/memory/recall/context-snapshot.ts) pins a commit sequence and includes its own subsequent writes. The latest local commit for each entry overrides the pinned version even after an intervening foreign write. A local deletion hides the pinned version. `asOf` reconstructs a historical view. Rolling back appends a revision.

### Write Governance, Anti-Poisoning, and Anti-Spoofing

[`governance.ts`](../../packages/coding-agent/src/knowledge/memory/governance.ts) checks scope, user quotes, revisions and tombstones. `assertSafeMemoryWrite` checks raw and decoded text using [single-layer decoding](../../packages/coding-agent/src/governance/security/secret-safety-view.ts), [credential detection](../../packages/coding-agent/src/governance/security/secret-redactor.ts) and [shared knowledge rules](../../packages/protocol/src/knowledge/safety.ts). The host stamps provenance and taint. [`MemoryToolRememberInputSchema`](../../packages/protocol/src/knowledge/memory.schema.ts) accepts workspace evidence paths. Only the host supplies file hashes, provenance and taint.

`untrusted_context` cannot save `hard_guardrail` or `pinned` memories. The [write transaction](../../src/main/ai/memory/store/mutations.ts) checks the effective values against the current database entry, including a pin inherited on update or recreation. Deletion preserves version history, records a tombstone and identifies related active keys for review.

### Asymmetric FTS5 Prefilter, TypeRetrieve Slots, and `taskPhase` Routing

Search can use the SQLite [FTS5 prefilter](../../src/main/ai/memory/store/fts.ts) above 64 active records. The index represents current heads only. A historical snapshot or intervening foreign write requires visibility-aware reads to avoid hiding older records.

[Explicit search](../../packages/coding-agent/src/knowledge/memory/recall/search.ts) and [automatic recall](../../packages/coding-agent/src/knowledge/memory/recall/selection.ts) share [query analysis, field matching and BM25 scoring](../../packages/coding-agent/src/knowledge/memory/recall/ranking.ts). Search matches keys, summaries and content. It computes term frequencies and scores once over the initial candidates, verifies matching evidence, then applies drift weights and quality thresholds before sorting. Warnings are added after scoring. `abstained` reports that no record qualified. `corpusMissing` lists terms absent from all candidates. Automatic recall filters by task phase and matches topics against keys and summaries. A project record takes precedence over a shared record with the same key regardless of input order.

[`packRecallSummaries`](../../packages/coding-agent/src/knowledge/memory/recall/packing.ts) packs [`projection.ts`](../../packages/coding-agent/src/knowledge/memory/projection.ts) JSONL summaries (escaping `<` as `\u003c`) into 8 KiB.

1. Pinned records and hard guardrails have a reserved 2,560-byte (2.5 KiB) Slot 0 allowance.
2. Explicitly named topic keys come next.
3. Preferences and policies leave 1,536 bytes (1.5 KiB) for waiting Slot 3 topics. When a topic is present, at most six similar background style variants per wording and trust context survive. Named, relevant, conditional and evidence-backed preferences bypass that sampling.
4. Ranked topics use the remaining space. Deferred preferences can fill unused capacity.

[Task phase](../../packages/coding-agent/src/runtime/step/ring-assembly.ts) affects unnamed topics. Explicitly requested topic keys bypass these phase filters. Rejected items are eligible only during verification.

- `focused_execution` skips episodic topics and beliefs without evidence.
- `verification` skips episodic topics and unmentioned soft style preferences. It can surface rejected approaches to avoid repeating them.
- `planning_or_qa` considers all topic classes.

### 6-State Evidence Verification and Pre-Edit Path-Bound Hints

[Write-time resolution](../../packages/coding-agent/src/knowledge/memory/evidence/resolve.ts) and [read-time verification](../../packages/coding-agent/src/knowledge/memory/evidence/verify.ts) share [file access and a bounded LRU cache](../../packages/coding-agent/src/knowledge/memory/evidence/filesystem.ts) for project evidence inside the workspace up to 1 MiB. Symbol binding records a [normalized token hash](../../packages/coding-agent/src/knowledge/memory/evidence/tokens.ts) at capture time. Later saves preserve the original evidence. Rename detection requires that stored hash. `sourceQuote` serves only as provenance. [Memory governance](../../packages/coding-agent/src/knowledge/memory/governance.ts) defines the severity and ranking weight (`driftRankingMultiplier`) of each state.

| `driftState` | Condition | Ranking / auto-recall impact |
| --- | --- | --- |
| `unverified` | No active workspace `cwd` available | `1.0x` |
| `fresh` | Whole-file SHA-256 matches, or symbol `snippetSha256` / comment-and-whitespace-stripped `normalizedTokenSha` matches | `1.0x` (formatting/comment edits stay `fresh`) |
| `moved` | The original name is missing and exactly one top-level symbol in the same file matches `normalizedTokenSha` | `1.0x` with `resolvedFilePath`, `resolvedSymbol` and a `(code moved: ...)` notice |
| `changed` | File changed or same-name symbol's token hash changed | `0.5x` ranking penalty + `[Stale memory: ...]` banner |
| `unresolved` | `>= 2` ambiguous moved symbol candidates match | `0.5x` ranking penalty + `[Stale memory: ...]` banner |
| `missing` | The file cannot be safely read inside the workspace, or no symbol matches | `0.2x` in search. Automatic recall keeps only pinned records, hard guardrails and explicitly named keys. |

[Context diagnostics](../../packages/coding-agent/src/context/diagnostics/part-preview.ts) report evidence drift independently of `verificationState`, which describes the claim itself. Records without evidence or drift signals still count toward their recall group and the overall total.

- **Path-bound hints.** [Turn context](../../packages/coding-agent/src/runtime/tools/memory-hints.ts) consults up to three drift-checked project candidates (prioritized by `compareFileLookupPriority`) on Read and as an Edit/Write fallback. Each session surfaces a path once. At most two escaped hints of 1 KiB each—formatted via `formatFileMemoryHint` in [`projection.ts`](../../packages/coding-agent/src/knowledge/memory/projection.ts)—carry the key, revision and trust markers. Changed, missing or ambiguous evidence gets a warning in place of the old rule.

### Memory sources and review

- **Save.** User preferences apply across projects. Project rules stay in one workspace. When you approve a memory, Mico links it to the original user message and checks any proposed quote against that message.
- **Recall.** Each turn receives relevant summaries with their conditions and exceptions. If a priority rule is too long, Mico points the model to the full record. [SearchMemory](../../packages/coding-agent/src/tools/knowledge/memory-tools.ts) omits the stored quote and chat identifiers.
- **Review.** In **Settings → Memory**, edit a record and choose **View original message** to see a redacted excerpt when the source is accessible. Restoring a version preserves later history. Forgetting a record removes it from future recall and leaves past chats intact.

## PlanFence Task Handoff

The [task handoff](../../packages/coding-agent/src/tools/tasks/task-progress-tool.ts) binds saved progress to files, symbols, Git HEAD and memory revisions. See the [protocol schema](../../packages/protocol/src/planning/task-progress.schema.ts) for field limits. The [PlanFence gate](../../packages/coding-agent/src/runtime/guards/plan-fence-gate.ts) checks dependencies at two points.

1. On admission it checks file metadata and schedules deeper [file, symbol and memory checks](../../packages/coding-agent/src/tools/tasks/dependencies.ts). Pending next steps or blockers can produce a reminder when space permits. `ReadTaskProgress` exposes drift explicitly.
2. Before `Edit`, `Write`, `ApplyEditPlan`, non-read-only MCP calls and shell commands outside read-only or verification paths, the [pre-action check](../../packages/coding-agent/src/runtime/guards/plan-fence.ts) can block work on stale dependencies. A new `RecordTaskProgress` refreshes the plan. Repeated drift after that refresh requires confirmation. Recorded self-edits with matching hashes are accounted for.
