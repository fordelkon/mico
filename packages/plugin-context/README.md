# @mico/plugin-context

[简体中文](README.zh-CN.md) · [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.md) · [Context and memory](../../docs/architecture/context-and-memory.md) · [Evaluation and verification](../../docs/architecture/evaluation-and-verification.md)

This plugin physically owns Mico's observation lifecycle, multi-stage working-view compression, world-state projection, verification checks, and Frontier Harness extensions. Its runtime uses pure TypeScript plus `zod` (zero QuickJS, MXC, or YAML dependencies) and depends strictly on [`@mico/coding-agent`](../coding-agent/README.md), [`@mico/agent-core`](../agent-core/README.md), [`@mico/ai-providers`](../ai-providers/README.md), and [`@mico/protocol`](../protocol/README.md), with zero cross-plugin or `@mico/agent-runtime` imports.

## Entry points

| [Public export](src/index.ts) | Use it for | Ownership |
| --- | --- | --- |
| [`createContextPlugin`](src/plugin.ts) / [`observationsStateKey`](src/plugin.ts) | Composable context plugin for `createSession` | Registers `ReadToolResult`, spills and log-crushes verbose `Bash`/`Grep` outputs in `onAfterToolResult`, and optionally mounts Frontier Harness extensions via `adaptLegacyExtension`. |
| [`TurnObservations`](src/observations/observations.ts), [`crushLogOrDiffObservation`](src/observations/log-crusher.ts), [`crushStructuredJsonObservation`](src/observations/smart-crusher.ts), [`computeFoldableSpans`](src/observations/foldable-spans.ts), [`computeYoungDalyOptimalInterval`](src/observations/young-daly.ts) | Observation handles, crushing and folding intervals | Content-addressed observation storage (with optional `ObservationBackingStore`), deterministic log/JSON crushers, foldable exploration spans, and Young-Daly intervals. |
| [`createReadToolResult`](src/tools/read-tool-result.ts), [`createFoldContextTool`](src/tools/fold-context-tool.ts), [`createTaskProgressTools`](src/tools/task-progress-tool.ts) | Observation retrieval, folding and PlanFence handoff | Builds `ReadToolResult`, `FoldContext`, and `ReadTaskProgress` / `RECORD_TASK_PROGRESS` tools plus `evaluatePlanFenceBeforeAction`. |
| [`prepareTurnInput`](src/context/provider-input.ts) / [`estimateTurnInput`](src/context/provider-input.ts), [`enforceBudgetAndArchive`](src/context/compression/budget-projection.ts), [`appendRuntimeMeter`](src/context/optional-input.ts), [`ReplayAnchors`](src/context/replay-anchors.ts) | Working-view compression and provider input projection | Runs the 4-stage `compression/*` pipeline (`ingest-caps`, `sawtooth-eviction`, `snip-and-archive`, `tool-shortener`, `budget-projection`), transient runtime meter, and replay anchor hygiene. |
| [`ContextBuilder`](src/context/context-builder.ts) / [`buildContextProjectionSnapshot`](src/context/context-builder.ts), [`buildProjectionBlocks`](src/context/world-state/projection-diff.ts), [`ProjectionTraceCollector`](src/context/world-state/trace-collector.ts) | Ring-tagged context projection and step diffs | Builds world-state snapshots, Anthropic/Responses wire framing analyses, step diffs, previews, and per-part transform traces across `world-state/*`. |
| [`buildVerdictReceipt`](src/verification/receipt.ts) / [`verifyVerdictReceipt`](src/verification/receipt.ts), [`scanAddedAntiCheatViolations`](src/verification/anti-cheat.ts), [`findBrokenFileLineCitations`](src/verification/citation-check.ts) | Deterministic verification subsystem (9 modules) | Verdicts, anti-cheat scanners, citation checks, expected checks, line diffs, locked-test guards, oscillation detection, and workspace hashing (`verification/*`). |
| [`createFrontierHarnessExtensions`](src/extensions/frontier.ts) & [`extensions/*`](src/extensions/index.ts) | Opt-in Frontier Harness extensions (10 modules) | Bundles `local-context-snapshot`, `reasoning-sandwich`, `edit-feedback`, `verification-gate`, and `spec-critic` with shared path, session-key, and shell helpers. |

## Compose with `createSession`

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createSession } from '@mico/coding-agent'
import { createContextPlugin } from '@mico/plugin-context'

export async function runVerifiedSession(provider: ChatProvider, cwd: string) {
  const session = await createSession({
    provider,
    cwd,
    plugins: [
      createContextPlugin({
        crushThresholdChars: 8_192,
        frontier: { verificationGate: { maxUnverifiedNudges: 1 } }
      })
    ]
  })
  try {
    return await session.prompt('Fix the failing unit test and verify the result.')
  } finally {
    await session.dispose()
  }
}
```

`ContextPluginOptions` accepts `backingStore` (optional durable `ObservationBackingStore`), `crushThresholdChars` (default `8_192`), and `frontier` (`FrontierHarnessExtensionOptions | false`).

## Boundaries and invariants

- **Observations and spill-on-crush**: [`TurnObservations`](src/observations/observations.ts) stores spilled outputs behind 24-hex handles and forks cleanly for read-only budget estimation (`forkForEstimate`). `createContextPlugin` only crushes non-error `Bash`/`Grep` outputs exceeding `crushThresholdChars` while keeping full output inspectable through `ReadToolResult`.
- **Non-destructive compression pipeline**: [`prepareTurnInput`](src/context/provider-input.ts) projects accepted history through `compression/*` ([`snip-and-archive.ts`](src/context/compression/snip-and-archive.ts), [`ingest-caps.ts`](src/context/compression/ingest-caps.ts), [`sawtooth-eviction.ts`](src/context/compression/sawtooth-eviction.ts), [`budget-projection.ts`](src/context/compression/budget-projection.ts), [`tool-shortener.ts`](src/context/compression/tool-shortener.ts)) without mutating durable journal rows.
- **World-state projection**: [`ContextBuilder`](src/context/context-builder.ts) and `world-state/*` ([`ring-taggers.ts`](src/context/world-state/ring-taggers.ts), [`projection-blocks.ts`](src/context/world-state/projection-blocks.ts), [`projection-diff.ts`](src/context/world-state/projection-diff.ts), [`artifact-preview.ts`](src/context/world-state/artifact-preview.ts), [`trace-collector.ts`](src/context/world-state/trace-collector.ts)) produce structured projection snapshots and diffs separately from model execution.
- **Structural plugin decoupling**: [`task-progress-tool.ts`](src/tools/task-progress-tool.ts) checks memory revision dependencies through the structural `TaskProgressMemoryChecker` / `PlanFenceMemoryRevisionChecker` port rather than importing `@mico/plugin-knowledge`. Verification-aware extensions accept an optional [`VerificationShellAnalyzer`](src/extensions/verification-command.ts) instead of importing `@mico/plugin-governance`.
- **Verification and Frontier isolation**: All 9 `verification/*` modules ([`anti-cheat.ts`](src/verification/anti-cheat.ts), [`anti-cheat-scanners.ts`](src/verification/anti-cheat-scanners.ts), [`citation-check.ts`](src/verification/citation-check.ts), [`expected-checks.ts`](src/verification/expected-checks.ts), [`line-diff.ts`](src/verification/line-diff.ts), [`locked-tests.ts`](src/verification/locked-tests.ts), [`oscillation-detector.ts`](src/verification/oscillation-detector.ts), [`receipt.ts`](src/verification/receipt.ts), [`workspace-hash.ts`](src/verification/workspace-hash.ts)) and all 10 `extensions/*` modules run standalone; [`createFrontierHarnessExtensions`](src/extensions/frontier.ts) forwards `shellAnalyzer` consistently to `reasoningSandwich`, `verificationGate`, and `specCritic`.

## Verification

Run `pnpm --filter @mico/plugin-context test` and `pnpm --filter @mico/plugin-context typecheck`.
