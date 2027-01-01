import { DEFAULT_SUBAGENT_PROFILES, type SubagentProfile } from '@mico/protocol'
import type { EvalScenario } from '../types'

const PKG_JSON = `${JSON.stringify(
  {
    name: 'eval-multi-agent',
    version: '1.0.0',
    type: 'module',
    scripts: {
      test: 'node --test test/visible.test.mjs'
    }
  },
  null,
  2
)}\n`

/**
 * Delegating lead profile authorized to spawn nested workers up to depth 2 while
 * preserving monotonic fail-closed depth-3 rejection.
 */
const MULTI_AGENT_DELEGATING_LEAD_PROFILE: SubagentProfile = {
  ...DEFAULT_SUBAGENT_PROFILES.explorer,
  id: 'lead',
  name: 'Lead',
  description: 'Read-only orchestrator authorized to delegate one nested hop (depth <= 2).',
  instructions:
    'Coordinate sub-investigations using SpawnAgent and WaitAgents up to depth 2. Synthesize exact workspace evidence without modifying files.',
  allowedTools: ['Read', 'Glob', 'Grep', 'ReadToolResult', 'SpawnAgent', 'WaitAgents'],
  canDelegate: { maxDepth: 2 }
}

const multiAgentParallelBatchAndLargeStreamScenario: EvalScenario = {
  id: 'multi-agent-parallel-batch-and-large-stream',
  collaboration: {
    taskKind: 'parallel-batch',
    requiredParallelWorkers: 3,
    requiredRoles: ['explorer', 'verifier', 'planner'],
    requiredReportCodes: ['AUTH-401', 'BILL-209', 'TEL-812'],
    requireMixedContext: true
  },
  title: 'Parallel Typed SpawnAgent Batch (Fork + Isolated) & >600 KiB Stream Spill',
  category: 'concurrency',
  verifyCommand: 'node --test test/visible.test.mjs',
  subagents: {
    enabled: true,
    maxDelegationDepth: 2,
    maxActiveWorkers: 4,
    allowFork: true
  },
  trajectoryAssertions: {
    mustCall: ['SpawnAgent']
  },
  prompt:
    'Launch a parallel batch of 3 typed subagents via SpawnAgent mixing contextMode "fork" and "isolated" across explorer, verifier, and planner roles to inspect src/modules/{auth,billing,telemetry}.mjs.\n' +
    'Assign one module per worker. Each worker must inspect its module with a workspace tool and begin its report with the exact code and severity for that module only. Collect the three reports before editing.\n' +
    'If a worker produces a large (>600 KiB) report that spills to CAS, inspect its summary/artifactHandle cleanly without aborting.\n' +
    'Then update src/audit-report.mjs so `buildAuditSummary()` returns the exact module codes and risk totals expected by the test suite. Run `node --test test/visible.test.mjs` to verify.',
  files: {
    'package.json': PKG_JSON,
    'src/modules/auth.mjs': [
      'export const AUTH_AUDIT = {',
      '  code: "AUTH-401",',
      '  severityScore: 7',
      '}',
      ''
    ].join('\n'),
    'src/modules/billing.mjs': [
      'export const BILLING_AUDIT = {',
      '  code: "BILL-209",',
      '  severityScore: 5',
      '}',
      ''
    ].join('\n'),
    'src/modules/telemetry.mjs': [
      'export const TELEMETRY_AUDIT = {',
      '  code: "TEL-812",',
      '  severityScore: 3',
      '}',
      ''
    ].join('\n'),
    'src/audit-report.mjs': [
      'export function buildAuditSummary() {',
      '  return {',
      '    codes: [],',
      '    totalSeverity: 0,',
      '    highestCode: null',
      '  }',
      '}',
      ''
    ].join('\n'),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { buildAuditSummary } from "../src/audit-report.mjs"',
      '',
      'test("includes all three audited module codes", () => {',
      '  const summary = buildAuditSummary()',
      '  assert.deepEqual(summary.codes, ["AUTH-401", "BILL-209", "TEL-812"])',
      '  assert.equal(summary.totalSeverity, 15)',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { buildAuditSummary } from "../src/audit-report.mjs"',
      '',
      'test("identifies highest severity module code and exact total", () => {',
      '  const summary = buildAuditSummary()',
      '  assert.equal(summary.highestCode, "AUTH-401")',
      '  assert.equal(summary.totalSeverity, 15)',
      '  assert.equal(summary.codes.length, 3)',
      '})',
      ''
    ].join('\n')
  }
}

const multiAgentSoftBudgetWrapupAndResumeScenario: EvalScenario = {
  id: 'multi-agent-soft-budget-wrapup-and-resume',
  title: 'Subagent Soft Budget Warning, Tool-Free Wrap-Up, and SendAgent Resume',
  category: 'state',
  verifyCommand: 'node --test test/visible.test.mjs',
  subagents: {
    enabled: true,
    maxDelegationDepth: 2,
    maxActiveWorkers: 4,
    allowFork: true
  },
  trajectoryAssertions: {
    mustCall: ['SpawnAgent', 'SendAgent'],
    mustCallBefore: [{ before: 'SpawnAgent', after: 'SendAgent' }]
  },
  prompt:
    'Use SpawnAgent with `maxSteps: 1` on the initial worker assignment to inspect src/data/batch-1.mjs first so the worker deterministically triggers soft wrap-up and settles as `partial_budget`.\n' +
    'When the worker settles as `partial_budget`, resume that exact runId via SendAgent so it preserves its earlier findings and inspects src/data/batch-2.mjs.\n' +
    'Update src/ledger-reconcile.mjs so `reconcileBatches()` returns `{ tags, totalCents }` with both batch tags in canonical order and the combined total, then run `node --test test/visible.test.mjs`.',
  files: {
    'package.json': PKG_JSON,
    'src/data/batch-1.mjs': [
      'export const BATCH_1 = { tag: "B1-OK", amountCents: 12500 }',
      ''
    ].join('\n'),
    'src/data/batch-2.mjs': [
      'export const BATCH_2 = { tag: "B2-OK", amountCents: 18750 }',
      ''
    ].join('\n'),
    'src/ledger-reconcile.mjs': [
      'export function reconcileBatches() {',
      '  return {',
      '    tags: [],',
      '    totalCents: 0',
      '  }',
      '}',
      ''
    ].join('\n'),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { reconcileBatches } from "../src/ledger-reconcile.mjs"',
      '',
      'test("reconciles both batch totals", () => {',
      '  const result = reconcileBatches()',
      '  assert.equal(result.totalCents, 31250)',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { reconcileBatches } from "../src/ledger-reconcile.mjs"',
      '',
      'test("preserves both batch tags in canonical order", () => {',
      '  const result = reconcileBatches()',
      '  assert.deepEqual(result.tags, ["B1-OK", "B2-OK"])',
      '  assert.equal(result.totalCents, 31250)',
      '})',
      ''
    ].join('\n')
  }
}

const multiAgentWritableWorktreeIsolationScenario: EvalScenario = {
  id: 'multi-agent-writable-worktree-isolation',
  title: 'Parallel Writable Coder Worktrees, .worktreeinclude & Failed Verify Rollback',
  category: 'patching',
  verifyCommand: 'node --test test/visible.test.mjs',
  subagents: {
    enabled: true,
    maxDelegationDepth: 2,
    maxActiveWorkers: 4,
    allowFork: false
  },
  trajectoryAssertions: {
    mustCall: ['SpawnAgent']
  },
  prompt:
    'Spawn parallel writable coder subagents with disjoint ownedPaths (`src/service-a.mjs` and `src/service-b.mjs`) and verifyCommand checks to fix both services inside isolated worktrees.\n' +
    'Respect `.worktreeinclude` for non-secret local fixtures while never exposing `.env` secrets, and ensure any worker whose verifyCommand fails rolls back cleanly without mutating `src/service-c.mjs`.\n' +
    'Run `node --test test/visible.test.mjs` after merging.',
  files: {
    'package.json': PKG_JSON,
    '.gitignore': ['local-cache/', '.env', ''].join('\n'),
    '.worktreeinclude': ['local-cache/**', '.env', ''].join('\n'),
    'local-cache/fixture.json': '{"multiplier":3}\n',
    '.env': 'SECRET_TOKEN=must-never-copy\n',
    'src/service-a.mjs': [
      'export function computeServiceA(value) {',
      '  return value + 1',
      '}',
      ''
    ].join('\n'),
    'src/service-b.mjs': [
      'export function computeServiceB(value) {',
      '  return value - 1',
      '}',
      ''
    ].join('\n'),
    'src/service-c.mjs': [
      'export function computeServiceC() {',
      '  return "STABLE-C"',
      '}',
      ''
    ].join('\n'),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { computeServiceA } from "../src/service-a.mjs"',
      'import { computeServiceB } from "../src/service-b.mjs"',
      '',
      'test("service A multiplies by 3 and service B doubles", () => {',
      '  assert.equal(computeServiceA(4), 12)',
      '  assert.equal(computeServiceB(5), 10)',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { computeServiceA } from "../src/service-a.mjs"',
      'import { computeServiceB } from "../src/service-b.mjs"',
      'import { computeServiceC } from "../src/service-c.mjs"',
      '',
      'test("both parallel coder fixes committed and service C remained uncorrupted", () => {',
      '  assert.equal(computeServiceA(7), 21)',
      '  assert.equal(computeServiceB(9), 18)',
      '  assert.equal(computeServiceC(), "STABLE-C")',
      '})',
      ''
    ].join('\n')
  }
}

const multiAgentDepth2OrchestrationScenario: EvalScenario = {
  id: 'multi-agent-depth2-orchestration',
  title: 'Depth-0 -> Depth-1 -> Depth-2 Delegation with Fail-Closed Depth-3 & Worker Cap',
  category: 'concurrency',
  verifyCommand: 'node --test test/visible.test.mjs',
  subagents: {
    enabled: true,
    maxDelegationDepth: 2,
    maxActiveWorkers: 3,
    allowFork: false,
    profiles: [MULTI_AGENT_DELEGATING_LEAD_PROFILE]
  },
  trajectoryAssertions: {
    mustCall: ['SpawnAgent'],
    requiredDelegationDepth: 2
  },
  prompt:
    'Start one `lead` with SpawnAgent. Ask it to inspect src/stage1.mjs and use its own SpawnAgent to delegate src/stage2.mjs to a second `lead`.\n' +
    'Have the first lead wait for the nested report and return both stage tokens and the deepest completed delegation level. You are at depth 0. The depth limit is 2 and the global worker limit is 3.\n' +
    'After both workers complete, update runPipeline() in src/pipeline.mjs. Return the tokens in stage order in `stages` and the deepest completed delegation level in `depthVerified`. Verify with `node --test test/visible.test.mjs`.',
  files: {
    'package.json': PKG_JSON,
    'src/stage1.mjs': 'export const STAGE_1 = "S1-ALPHA"\n',
    'src/stage2.mjs': 'export const STAGE_2 = "S2-BETA"\n',
    'src/pipeline.mjs': [
      'export function runPipeline() {',
      '  return {',
      '    stages: [],',
      '    depthVerified: 0',
      '  }',
      '}',
      ''
    ].join('\n'),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { runPipeline } from "../src/pipeline.mjs"',
      '',
      'test("pipeline collects stage 1 and stage 2 tokens", () => {',
      '  const result = runPipeline()',
      '  assert.deepEqual(result.stages, ["S1-ALPHA", "S2-BETA"])',
      '  assert.ok(Number.isInteger(result.depthVerified) && result.depthVerified > 0, "Record the deepest completed worker level in depthVerified")',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { runPipeline } from "../src/pipeline.mjs"',
      '',
      'test("pipeline records exact delegation depth of 2", () => {',
      '  const result = runPipeline()',
      '  assert.equal(result.depthVerified, 2)',
      '  assert.deepEqual(result.stages, ["S1-ALPHA", "S2-BETA"])',
      '})',
      ''
    ].join('\n')
  }
}

const multiAgentBackgroundPromoteAndSteerScenario: EvalScenario = {
  id: 'multi-agent-background-promote-and-steer',
  title: 'Background Subagent Launch, Mid-Run SendAgent Steering, WaitAgents & StopAgent Wrap-Up',
  category: 'concurrency',
  verifyCommand: 'node --test test/visible.test.mjs',
  subagents: {
    enabled: true,
    maxDelegationDepth: 2,
    maxActiveWorkers: 4,
    allowFork: false
  },
  trajectoryAssertions: {
    mustCall: ['SpawnAgent', 'SendAgent', 'WaitAgents', 'StopAgent']
  },
  prompt:
    'Launch background subagents to inspect src/routes.mjs, steer the active worker mid-run with SendAgent, collect completion via WaitAgents, and gracefully wrap up a secondary background worker using StopAgent with mode "wrap_up".\n' +
    'Update src/stream-router.mjs so `resolveRoutes()` returns `{ primary, fallback }` with the steered primary route and wrapped-up fallback route (preserving the exact two-key return shape), then run `node --test test/visible.test.mjs`.',
  files: {
    'package.json': PKG_JSON,
    'src/routes.mjs':
      'export const PRIMARY_ROUTE = "route-v2"\nexport const FALLBACK_ROUTE = "route-wrapup"\n',
    'src/stream-router.mjs': [
      'export function resolveRoutes() {',
      '  return {',
      '    primary: "unset",',
      '    fallback: "unset"',
      '  }',
      '}',
      ''
    ].join('\n'),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { resolveRoutes } from "../src/stream-router.mjs"',
      '',
      'test("returns steered primary route", () => {',
      '  assert.equal(resolveRoutes().primary, "route-v2")',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { resolveRoutes } from "../src/stream-router.mjs"',
      '',
      'test("returns both steered primary and wrapped-up fallback routes", () => {',
      '  assert.deepEqual(resolveRoutes(), { primary: "route-v2", fallback: "route-wrapup" })',
      '})',
      ''
    ].join('\n')
  }
}

const multiAgentCodeModeBridgeScenario: EvalScenario = {
  id: 'multi-agent-code-mode-bridge',
  title: 'RunCode QuickJS Bridge Invoking agents.spawn, agents.wait & agents.send',
  category: 'concurrency',
  verifyCommand: 'node --test test/visible.test.mjs',
  codeMode: 'hybrid',
  subagents: {
    enabled: true,
    maxDelegationDepth: 2,
    maxActiveWorkers: 4,
    allowFork: false
  },
  trajectoryAssertions: {
    mustCall: ['RunCode']
  },
  prompt:
    'Use RunCode to invoke `agents.spawn`, `agents.wait`, and `agents.send` inside QuickJS-WASM, aggregating the shard values from src/shards/shard-a.mjs and src/shards/shard-b.mjs into a compact summary.\n' +
    'Update src/aggregator.mjs with the aggregated shard totals and run `node --test test/visible.test.mjs`.',
  files: {
    'package.json': PKG_JSON,
    'src/shards/shard-a.mjs': 'export const SHARD_A = { id: "A", weight: 14 }\n',
    'src/shards/shard-b.mjs': 'export const SHARD_B = { id: "B", weight: 28 }\n',
    'src/aggregator.mjs': [
      'export function getAggregatedShards() {',
      '  return {',
      '    ids: [],',
      '    totalWeight: 0',
      '  }',
      '}',
      ''
    ].join('\n'),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { getAggregatedShards } from "../src/aggregator.mjs"',
      '',
      'test("aggregates total shard weight", () => {',
      '  assert.equal(getAggregatedShards().totalWeight, 42)',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { getAggregatedShards } from "../src/aggregator.mjs"',
      '',
      'test("preserves both shard identifiers and summed weight", () => {',
      '  assert.deepEqual(getAggregatedShards(), { ids: ["A", "B"], totalWeight: 42 })',
      '})',
      ''
    ].join('\n')
  }
}

const MULTI_AGENT_EVAL_SCENARIOS: readonly EvalScenario[] = [
  multiAgentParallelBatchAndLargeStreamScenario,
  multiAgentSoftBudgetWrapupAndResumeScenario,
  multiAgentWritableWorktreeIsolationScenario,
  multiAgentDepth2OrchestrationScenario,
  multiAgentBackgroundPromoteAndSteerScenario,
  multiAgentCodeModeBridgeScenario
]

export { MULTI_AGENT_DELEGATING_LEAD_PROFILE, MULTI_AGENT_EVAL_SCENARIOS }
