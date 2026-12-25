import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { arch, cpus, freemem, loadavg, platform, totalmem } from 'node:os'

import type { HarnessApprovalPolicy, HarnessAutoCompactionOptions } from '../harness/types'
import type { PromptPreset } from '../prompt/system-prompt'
import { resolveActiveBashSandbox } from '../tools/operations/bash'
import type { ActiveBashSandbox, LocalBashSandboxMode } from '../tools/operations/types'
import type { ToolProfile } from '../tools/workspace-tools'
import type { EvalArm, EvalCostPricing, EvalScenario } from './types'

const GIT_PROBE_TIMEOUT_MS = 2_000
const BYTES_PER_GIB = 1024 ** 3

const ETCSOVG_LAYERS = [
  'execution',
  'tool',
  'context',
  'scheduling',
  'observability',
  'verification',
  'governance'
] as const

type EtcsovgLayerName = (typeof ETCSOVG_LAYERS)[number]

type CanonicalJsonPrimitive = string | number | boolean | null
type CanonicalJsonObject = { readonly [key: string]: CanonicalJsonValue }
type CanonicalJsonValue =
  CanonicalJsonPrimitive | readonly CanonicalJsonValue[] | CanonicalJsonObject

/**
 * Host environment noise fingerprint captured alongside an evaluation run
 * to make infrastructure variance, git state, and actual OS sandbox enforcement auditable.
 */
interface EvalHostEnvironmentFingerprint {
  readonly nodeVersion: string
  readonly platform: string
  readonly arch: string
  readonly cpuCount: number
  readonly totalMemoryBytes: number
  readonly freeMemoryBytes: number
  readonly loadAverage1m: number | null
  readonly gitSha: string | null
  readonly gitDirty: boolean | null
  readonly activeAutoSandbox: ActiveBashSandbox
  readonly capturedAt: string
}

type EtcsovgExecutionLayer = {
  readonly protocolLabel: string
  readonly modelId: string
  readonly thinkingEffort: string
  readonly hasDynamicExtensionFactory: boolean
  readonly dynamicExtensionFactoryName: string | null
  readonly dynamicExtensionFactorySha256: string | null
  readonly extensionNames: readonly string[]
}

type EtcsovgToolLayer = {
  readonly toolProfile: ToolProfile
  readonly extensionNames: readonly string[]
}

type EtcsovgAutoCompactionDisclosure = {
  readonly enabled: boolean
  readonly budgetTokens: number | null
  readonly contextWindow: number | null
  readonly reserveTokens: number | null
  readonly keepRecentTokens: number | null
  readonly midTurn: boolean | null
  readonly maxSummaryChars: number | null
}

type EtcsovgContextLayer = {
  readonly promptPreset: PromptPreset
  readonly cacheRetention: 'none' | 'short' | 'long'
  readonly enableObservations: boolean | null
  readonly applicationInputBudgetTokens: number | false | null
  readonly autoCompaction: EtcsovgAutoCompactionDisclosure | null
  readonly discoverGuidance: boolean
  readonly discoverSkills: boolean
  readonly appendSystemPromptSha256: string | null
  readonly appendSystemPromptLength: number
  readonly extensionNames: readonly string[]
}

type EtcsovgSchedulingLayer = {
  readonly maxSteps: number | null
  readonly extensionHookTimeoutMs: number | null
  readonly schedule: string
  readonly extensionNames: readonly string[]
}

type EtcsovgObservabilityLayer = {
  readonly telemetryCollector: 'agent-core-span-collector'
  readonly trajectoryRecording: boolean
  readonly extensionNames: readonly string[]
}

type EtcsovgVerificationLayer = {
  readonly extensionNames: readonly string[]
  readonly hasVerificationGate: boolean
  readonly hasSpecCritic: boolean
}

type EtcsovgApprovalPolicyDisclosure = {
  readonly mode: 'auto-approve' | 'deny-all' | 'custom'
  readonly policyName: string | null
  readonly policySha256: string | null
}

type EtcsovgGovernanceLayer = {
  readonly approval: EtcsovgApprovalPolicyDisclosure
  readonly requestedSandbox: LocalBashSandboxMode
  readonly resolvedSandbox: ActiveBashSandbox
  readonly denyNetwork: boolean
  readonly extensionNames: readonly string[]
}

type EtcsovgLayerHashes = {
  readonly execution: string
  readonly tool: string
  readonly context: string
  readonly scheduling: string
  readonly observability: string
  readonly verification: string
  readonly governance: string
}

type EtcsovgLayerDiff = {
  readonly execution: boolean
  readonly tool: boolean
  readonly context: boolean
  readonly scheduling: boolean
  readonly observability: boolean
  readonly verification: boolean
  readonly governance: boolean
}

type MutableEtcsovgLayerExtensionLists = {
  execution: string[]
  tool: string[]
  context: string[]
  scheduling: string[]
  observability: string[]
  verification: string[]
  governance: string[]
}

/** Deterministic 7-layer ETCSOVG disclosure for one evaluation arm. */
interface EtcsovgArmDisclosure {
  readonly armId: string
  readonly label: string
  readonly execution: EtcsovgExecutionLayer
  readonly tool: EtcsovgToolLayer
  readonly context: EtcsovgContextLayer
  readonly scheduling: EtcsovgSchedulingLayer
  readonly observability: EtcsovgObservabilityLayer
  readonly verification: EtcsovgVerificationLayer
  readonly governance: EtcsovgGovernanceLayer
  readonly layerHashes: Readonly<Record<EtcsovgLayerName, string>>
  readonly configHash: string
}

interface DiscloseEvalArmOptions {
  readonly protocolLabel?: string
  readonly modelId?: string
  readonly schedule?: string
  readonly activeAutoSandbox?: ActiveBashSandbox
  /** Static extension names declared for dynamic `createExtensions` factories. */
  readonly declaredExtensions?: readonly string[]
  /** Default network-isolation toggle when `arm.denyNetwork` is not explicitly set. */
  readonly denyNetwork?: boolean
}

interface BuildEvalDisclosureManifestOptions {
  readonly scenarios?: readonly EvalScenario[]
  readonly armA: EvalArm
  readonly armB: EvalArm
  readonly protocolLabel: string
  readonly modelId: string
  /** Optional per-arm model override when comparing two models; defaults to `modelId`. */
  readonly armAModelId?: string
  /** Optional per-arm model override when comparing two models; defaults to `modelId`. */
  readonly armBModelId?: string
  /** Optional per-arm protocol override; defaults to `protocolLabel`. */
  readonly armAProtocolLabel?: string
  /** Optional per-arm protocol override; defaults to `protocolLabel`. */
  readonly armBProtocolLabel?: string
  /** Static extension names declared for Arm A when using `createExtensions`. */
  readonly armADeclaredExtensions?: readonly string[]
  /** Static extension names declared for Arm B when using `createExtensions`. */
  readonly armBDeclaredExtensions?: readonly string[]
  /** Suite-level network-isolation default applied when an arm omits `denyNetwork`. */
  readonly denyNetwork?: boolean
  readonly pricing?: EvalCostPricing
  readonly schedule?: string
  readonly suiteClass?: string
  readonly hostFingerprint?: EvalHostEnvironmentFingerprint
  /** Working directory used when capturing `hostFingerprint` automatically. */
  readonly cwd?: string
}

/** Paired evaluation disclosure manifest with ETCSOVG layer diffs and confounding checks. */
interface EvalDisclosureManifest {
  /** Digests cover the task, fixtures, held-out tests and grading policy without publishing them. */
  readonly scenarioDigests?: Readonly<Record<string, string>>
  readonly schemaVersion: 1
  readonly protocolLabel: string
  readonly modelId: string
  readonly pricing: EvalCostPricing | null
  readonly schedule: string
  readonly suiteClass: string
  readonly hostFingerprint: EvalHostEnvironmentFingerprint
  readonly armA: EtcsovgArmDisclosure
  readonly armB: EtcsovgArmDisclosure
  readonly layerDiff: Readonly<Record<EtcsovgLayerName, boolean>>
  readonly changedLayers: readonly EtcsovgLayerName[]
  readonly modelChanged: boolean
  readonly harnessChanged: boolean
  readonly singleVariableIsolated: boolean
  readonly confoundingRisks: readonly string[]
  readonly manifestHash: string
}

const KNOWN_EXTENSION_LAYERS = new Map<string, EtcsovgLayerName>([
  ['local-context-snapshot', 'context'],
  ['edit-feedback-and-breaker', 'tool'],
  ['reasoning-sandwich', 'scheduling'],
  ['pre-completion-verification-gate', 'verification'],
  ['l3-spec-critic', 'verification'],
  ['spec-critic', 'verification']
])

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Include executable validators and fault matchers that ordinary JSON would silently omit. */
function fingerprintEvalConfig(
  value: EvalScenario | Readonly<Record<string, CanonicalJsonValue | EvalArm | undefined>>
): string {
  return sha256Hex(
    JSON.stringify(
      value,
      (_key, item: CanonicalJsonValue | RegExp | ((...args: never[]) => void)) => {
        if (item instanceof Function) return { functionSource: item.toString() }
        if (item instanceof RegExp) return { pattern: item.source, flags: item.flags }
        if (item instanceof Object && !Array.isArray(item)) {
          return Object.fromEntries(
            Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          )
        }
        return item
      }
    )
  )
}

function runGitProbe(args: readonly string[], cwd: string): string | null {
  try {
    const result = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: GIT_PROBE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    if (result.error || result.status !== 0) return null
    return result.stdout
  } catch {
    return null
  }
}

/**
 * Captures the current host environment noise fingerprint.
 * Git metadata probes degrade safely to `null` outside git repositories or when git is unavailable.
 */
function captureHostEnvironmentFingerprint(cwd?: string): EvalHostEnvironmentFingerprint {
  const targetCwd = cwd ?? process.cwd()
  const shaOutput = runGitProbe(['rev-parse', 'HEAD'], targetCwd)
  const gitSha = shaOutput !== null && shaOutput.trim().length > 0 ? shaOutput.trim() : null
  const statusOutput = runGitProbe(['status', '--porcelain'], targetCwd)
  const gitDirty = statusOutput !== null ? statusOutput.trim().length > 0 : null

  const rawLoad1m = process.platform === 'win32' ? Number.NaN : loadavg()[0]
  const loadAverage1m =
    rawLoad1m !== undefined && Number.isFinite(rawLoad1m) ? Math.round(rawLoad1m * 100) / 100 : null

  return {
    nodeVersion: process.version,
    platform: platform(),
    arch: arch(),
    cpuCount: cpus().length,
    totalMemoryBytes: totalmem(),
    freeMemoryBytes: freemem(),
    loadAverage1m,
    gitSha,
    gitDirty,
    activeAutoSandbox: resolveActiveBashSandbox('auto'),
    capturedAt: new Date().toISOString()
  }
}

function classifyExtensionLayer(name: string): EtcsovgLayerName {
  const known = KNOWN_EXTENSION_LAYERS.get(name)
  if (known !== undefined) return known
  const lower = name.toLowerCase()
  if (/verif|critic|gate|cheat|check/.test(lower)) return 'verification'
  if (/guard|policy|sandbox|approv|secur|govern|network/.test(lower)) return 'governance'
  if (/telemetry|trace|audit|observ|metric|log/.test(lower)) return 'observability'
  if (/context|compact|memory|prompt|snapshot|cache/.test(lower)) return 'context'
  if (/schedule|sandwich|budget|timeout|step|retry/.test(lower)) return 'scheduling'
  if (/tool|edit|bash|read|search|write/.test(lower)) return 'tool'
  return 'execution'
}

function normalizeAutoCompaction(
  options: HarnessAutoCompactionOptions | undefined
): EtcsovgAutoCompactionDisclosure | null {
  if (options === undefined) return null
  return {
    enabled: options.enabled,
    budgetTokens: options.budgetTokens ?? null,
    contextWindow: options.contextWindow ?? null,
    reserveTokens: options.reserveTokens ?? null,
    keepRecentTokens: options.keepRecentTokens ?? null,
    midTurn: options.midTurn ?? null,
    maxSummaryChars: options.maxSummaryChars ?? null
  }
}

function normalizeApprovalPolicy(
  approval: HarnessApprovalPolicy | undefined
): EtcsovgApprovalPolicyDisclosure {
  if (approval === undefined || approval === 'auto-approve') {
    return { mode: 'auto-approve', policyName: null, policySha256: null }
  }
  if (approval === 'deny-all') {
    return { mode: 'deny-all', policyName: null, policySha256: null }
  }
  return {
    mode: 'custom',
    policyName: approval.name ? approval.name : null,
    policySha256: sha256Hex(approval.toString())
  }
}

function resolveDisclosedSandbox(
  mode: LocalBashSandboxMode,
  activeAutoSandbox?: ActiveBashSandbox
): ActiveBashSandbox {
  if (mode === 'none') return 'none'
  if (mode === 'auto' && activeAutoSandbox !== undefined) return activeAutoSandbox
  return resolveActiveBashSandbox(mode)
}

/** Decomposes an `EvalArm` into deterministic, SHA-256 hashed ETCSOVG layer disclosures. */
function discloseEvalArm(arm: EvalArm, options: DiscloseEvalArmOptions = {}): EtcsovgArmDisclosure {
  const extensionsByLayer: MutableEtcsovgLayerExtensionLists = {
    execution: [],
    tool: [],
    context: [],
    scheduling: [],
    observability: [],
    verification: [],
    governance: []
  }

  const seenExtensions = new Set<string>()
  const addExtensionName = (rawName: string): void => {
    const name = rawName.trim()
    if (name.length === 0 || seenExtensions.has(name)) return
    seenExtensions.add(name)
    extensionsByLayer[classifyExtensionLayer(name)].push(name)
  }

  for (const extension of arm.extensions ?? []) {
    addExtensionName(extension.name)
  }
  for (const declaredName of options.declaredExtensions ?? []) {
    addExtensionName(declaredName)
  }

  const requestedSandbox: LocalBashSandboxMode = arm.sandbox ?? 'none'
  const resolvedSandbox = resolveDisclosedSandbox(requestedSandbox, options.activeAutoSandbox)
  const denyNetwork = arm.denyNetwork ?? options.denyNetwork ?? false

  const execution: EtcsovgExecutionLayer = {
    protocolLabel: options.protocolLabel ?? 'unspecified',
    modelId: options.modelId ?? 'unspecified',
    thinkingEffort: arm.thinkingEffort ?? 'none',
    hasDynamicExtensionFactory: arm.createExtensions !== undefined,
    dynamicExtensionFactoryName:
      arm.createExtensions !== undefined && arm.createExtensions.name
        ? arm.createExtensions.name
        : null,
    dynamicExtensionFactorySha256:
      arm.createExtensions !== undefined ? sha256Hex(arm.createExtensions.toString()) : null,
    extensionNames: extensionsByLayer.execution
  }

  const tool: EtcsovgToolLayer = {
    toolProfile: arm.toolProfile ?? 'standard',
    extensionNames: extensionsByLayer.tool
  }

  const context: EtcsovgContextLayer = {
    promptPreset: arm.promptPreset ?? 'standard',
    cacheRetention: arm.cacheRetention ?? 'none',
    enableObservations: arm.enableObservations ?? null,
    applicationInputBudgetTokens: arm.applicationInputBudgetTokens ?? null,
    autoCompaction: normalizeAutoCompaction(arm.autoCompaction),
    discoverGuidance: arm.discoverGuidance ?? false,
    discoverSkills: arm.discoverSkills ?? false,
    appendSystemPromptSha256:
      arm.appendSystemPrompt !== undefined && arm.appendSystemPrompt.length > 0
        ? sha256Hex(arm.appendSystemPrompt)
        : null,
    appendSystemPromptLength: arm.appendSystemPrompt?.length ?? 0,
    extensionNames: extensionsByLayer.context
  }

  const scheduling: EtcsovgSchedulingLayer = {
    maxSteps: arm.maxSteps ?? null,
    extensionHookTimeoutMs: arm.extensionHookTimeoutMs ?? null,
    schedule: options.schedule ?? 'alternating-ab-ba',
    extensionNames: extensionsByLayer.scheduling
  }

  const observability: EtcsovgObservabilityLayer = {
    telemetryCollector: 'agent-core-span-collector',
    trajectoryRecording: true,
    extensionNames: extensionsByLayer.observability
  }

  const verification: EtcsovgVerificationLayer = {
    extensionNames: extensionsByLayer.verification,
    hasVerificationGate: extensionsByLayer.verification.includes(
      'pre-completion-verification-gate'
    ),
    hasSpecCritic:
      extensionsByLayer.verification.includes('l3-spec-critic') ||
      extensionsByLayer.verification.includes('spec-critic')
  }

  const governance: EtcsovgGovernanceLayer = {
    approval: normalizeApprovalPolicy(arm.approval),
    requestedSandbox,
    resolvedSandbox,
    denyNetwork,
    extensionNames: extensionsByLayer.governance
  }

  const layerHashes: EtcsovgLayerHashes = {
    execution: fingerprintEvalConfig(execution),
    tool: fingerprintEvalConfig(tool),
    context: fingerprintEvalConfig(context),
    scheduling: fingerprintEvalConfig(scheduling),
    observability: fingerprintEvalConfig(observability),
    verification: fingerprintEvalConfig(verification),
    governance: fingerprintEvalConfig(governance)
  }

  const configHash = fingerprintEvalConfig(layerHashes)

  return {
    armId: arm.id,
    label: arm.label,
    execution,
    tool,
    context,
    scheduling,
    observability,
    verification,
    governance,
    layerHashes,
    configHash
  }
}

function hashExecutionHarness(execution: EtcsovgExecutionLayer): string {
  return fingerprintEvalConfig({
    protocolLabel: execution.protocolLabel,
    thinkingEffort: execution.thinkingEffort,
    hasDynamicExtensionFactory: execution.hasDynamicExtensionFactory,
    dynamicExtensionFactoryName: execution.dynamicExtensionFactoryName,
    dynamicExtensionFactorySha256: execution.dynamicExtensionFactorySha256,
    extensionNames: execution.extensionNames
  })
}

function normalizePricingForHash(pricing: EvalCostPricing | null): CanonicalJsonValue {
  if (pricing === null) return null
  return {
    inputPerMTok: pricing.inputPerMTok,
    cacheWritePerMTok: pricing.cacheWritePerMTok,
    cacheReadPerMTok: pricing.cacheReadPerMTok,
    outputPerMTok: pricing.outputPerMTok
  }
}

/**
 * Builds a paired ETCSOVG 7-layer disclosure manifest comparing `armA` and `armB`,
 * flagging multi-layer and simultaneous model+harness confounding risks.
 */
function buildEvalDisclosureManifest(
  options: BuildEvalDisclosureManifestOptions
): EvalDisclosureManifest {
  const schedule = options.schedule ?? 'alternating-ab-ba'
  const suiteClass = options.suiteClass ?? 'unspecified'
  const pricing = options.pricing ?? null
  const hostFingerprint = options.hostFingerprint ?? captureHostEnvironmentFingerprint(options.cwd)

  const effectiveModelA = options.armAModelId ?? options.modelId
  const effectiveModelB = options.armBModelId ?? options.modelId
  const effectiveProtocolA = options.armAProtocolLabel ?? options.protocolLabel
  const effectiveProtocolB = options.armBProtocolLabel ?? options.protocolLabel

  const armA = discloseEvalArm(options.armA, {
    protocolLabel: effectiveProtocolA,
    modelId: effectiveModelA,
    schedule,
    activeAutoSandbox: hostFingerprint.activeAutoSandbox,
    declaredExtensions: options.armADeclaredExtensions,
    denyNetwork: options.denyNetwork
  })
  const armB = discloseEvalArm(options.armB, {
    protocolLabel: effectiveProtocolB,
    modelId: effectiveModelB,
    schedule,
    activeAutoSandbox: hostFingerprint.activeAutoSandbox,
    declaredExtensions: options.armBDeclaredExtensions,
    denyNetwork: options.denyNetwork
  })

  const layerDiff: EtcsovgLayerDiff = {
    execution: armA.layerHashes.execution !== armB.layerHashes.execution,
    tool: armA.layerHashes.tool !== armB.layerHashes.tool,
    context: armA.layerHashes.context !== armB.layerHashes.context,
    scheduling: armA.layerHashes.scheduling !== armB.layerHashes.scheduling,
    observability: armA.layerHashes.observability !== armB.layerHashes.observability,
    verification: armA.layerHashes.verification !== armB.layerHashes.verification,
    governance: armA.layerHashes.governance !== armB.layerHashes.governance
  }

  const changedLayers: EtcsovgLayerName[] = ETCSOVG_LAYERS.filter((layer) => layerDiff[layer])
  const modelChanged = effectiveModelA !== effectiveModelB
  const executionHarnessChanged =
    hashExecutionHarness(armA.execution) !== hashExecutionHarness(armB.execution)
  const nonExecutionChanged = ETCSOVG_LAYERS.some(
    (layer) => layer !== 'execution' && layerDiff[layer]
  )
  const harnessChanged = executionHarnessChanged || nonExecutionChanged
  const modelAndHarnessConfounded = modelChanged && harnessChanged
  const singleVariableIsolated = changedLayers.length <= 1 && !modelAndHarnessConfounded

  const confoundingRisks: string[] = []
  if (modelAndHarnessConfounded) {
    confoundingRisks.push(
      `Model and harness changed simultaneously (${effectiveModelA} -> ${effectiveModelB} alongside harness mutations); causal attribution is confounded.`
    )
  }
  if (changedLayers.length > 1) {
    confoundingRisks.push(
      `Multiple ETCSOVG layers changed simultaneously (${changedLayers.join(', ')}); results measure a bundled intervention rather than a single-variable ablation.`
    )
  }
  const armAHasUndeclaredFactory =
    armA.execution.hasDynamicExtensionFactory && options.armADeclaredExtensions === undefined
  const armBHasUndeclaredFactory =
    armB.execution.hasDynamicExtensionFactory && options.armBDeclaredExtensions === undefined
  if (armAHasUndeclaredFactory || armBHasUndeclaredFactory) {
    confoundingRisks.push(
      'Dynamic createExtensions factory is present; static manifest hashing cannot decompose dynamically constructed extensions into individual ETCSOVG layers.'
    )
  }
  if (
    (armA.governance.requestedSandbox !== 'none' && armA.governance.resolvedSandbox === 'none') ||
    (armB.governance.requestedSandbox !== 'none' && armB.governance.resolvedSandbox === 'none')
  ) {
    confoundingRisks.push(
      'Requested OS sandbox downgraded to "none" on this host; governance isolation is not enforced at runtime.'
    )
  }

  const scenarioDigests =
    options.scenarios &&
    Object.fromEntries(
      options.scenarios.map((scenario) => [scenario.id, fingerprintEvalConfig(scenario)])
    )
  const manifestHash = fingerprintEvalConfig({
    ...(scenarioDigests && { scenarioDigests }),
    schemaVersion: 1,
    protocolLabel: options.protocolLabel,
    modelId: options.modelId,
    pricing: normalizePricingForHash(pricing),
    schedule,
    suiteClass,
    armAConfigHash: armA.configHash,
    armBConfigHash: armB.configHash
  })

  return {
    schemaVersion: 1,
    protocolLabel: options.protocolLabel,
    modelId: options.modelId,
    pricing,
    schedule,
    suiteClass,
    hostFingerprint,
    armA,
    armB,
    layerDiff,
    changedLayers,
    modelChanged,
    harnessChanged,
    singleVariableIsolated,
    confoundingRisks,
    ...(scenarioDigests && { scenarioDigests }),
    manifestHash
  }
}

function escapeTableCell(value: string): string {
  return value.replaceAll('\r', ' ').replaceAll('\n', ' ').replaceAll('|', '\\|')
}

function formatGiB(bytes: number): string {
  return (bytes / BYTES_PER_GIB).toFixed(1)
}

function formatShortHash(hash: string): string {
  return hash.slice(0, 12)
}

function formatGitRevision(fingerprint: EvalHostEnvironmentFingerprint): string {
  if (fingerprint.gitSha === null) return 'n/a'
  const shortSha = fingerprint.gitSha.slice(0, 12)
  const dirtySuffix =
    fingerprint.gitDirty === null ? '' : fingerprint.gitDirty ? ' (dirty)' : ' (clean)'
  return `${shortSha}${dirtySuffix}`
}

function summarizeLayer(arm: EtcsovgArmDisclosure, layer: EtcsovgLayerName): string {
  if (layer === 'execution') {
    const parts = [
      `model=${arm.execution.modelId}`,
      `protocol=${arm.execution.protocolLabel}`,
      `thinking=${arm.execution.thinkingEffort}`
    ]
    if (arm.execution.hasDynamicExtensionFactory) {
      parts.push(`factory=${arm.execution.dynamicExtensionFactoryName ?? 'anonymous'}`)
    }
    if (arm.execution.extensionNames.length > 0) {
      parts.push(`ext=[${arm.execution.extensionNames.join(',')}]`)
    }
    return parts.join(', ')
  }
  if (layer === 'tool') {
    const parts = [`profile=${arm.tool.toolProfile}`]
    if (arm.tool.extensionNames.length > 0) {
      parts.push(`ext=[${arm.tool.extensionNames.join(',')}]`)
    }
    return parts.join(', ')
  }
  if (layer === 'context') {
    const parts = [
      `preset=${arm.context.promptPreset}`,
      `cache=${arm.context.cacheRetention}`,
      `guidance=${String(arm.context.discoverGuidance)}`,
      `skills=${String(arm.context.discoverSkills)}`
    ]
    if (arm.context.enableObservations !== null) {
      parts.push(`obs=${String(arm.context.enableObservations)}`)
    }
    if (arm.context.applicationInputBudgetTokens !== null) {
      parts.push(`budget=${String(arm.context.applicationInputBudgetTokens)}`)
    }
    if (arm.context.autoCompaction !== null) {
      parts.push(`autoCompact=${String(arm.context.autoCompaction.enabled)}`)
    }
    if (arm.context.appendSystemPromptLength > 0) {
      parts.push(`appendPrompt=${arm.context.appendSystemPromptLength}ch`)
    }
    if (arm.context.extensionNames.length > 0) {
      parts.push(`ext=[${arm.context.extensionNames.join(',')}]`)
    }
    return parts.join(', ')
  }
  if (layer === 'scheduling') {
    const parts = [
      `maxSteps=${arm.scheduling.maxSteps === null ? 'default' : String(arm.scheduling.maxSteps)}`,
      `schedule=${arm.scheduling.schedule}`
    ]
    if (arm.scheduling.extensionHookTimeoutMs !== null) {
      parts.push(`hookTimeoutMs=${arm.scheduling.extensionHookTimeoutMs}`)
    }
    if (arm.scheduling.extensionNames.length > 0) {
      parts.push(`ext=[${arm.scheduling.extensionNames.join(',')}]`)
    }
    return parts.join(', ')
  }
  if (layer === 'observability') {
    const parts = [
      `telemetry=${arm.observability.telemetryCollector}`,
      `trajectory=${String(arm.observability.trajectoryRecording)}`
    ]
    if (arm.observability.extensionNames.length > 0) {
      parts.push(`ext=[${arm.observability.extensionNames.join(',')}]`)
    }
    return parts.join(', ')
  }
  if (layer === 'verification') {
    const parts = [
      `gate=${String(arm.verification.hasVerificationGate)}`,
      `critic=${String(arm.verification.hasSpecCritic)}`
    ]
    if (arm.verification.extensionNames.length > 0) {
      parts.push(`ext=[${arm.verification.extensionNames.join(',')}]`)
    }
    return parts.join(', ')
  }
  const parts = [
    `approval=${arm.governance.approval.mode}`,
    `sandbox=${arm.governance.requestedSandbox}(active:${arm.governance.resolvedSandbox})`,
    `netIso=${String(arm.governance.denyNetwork)}`
  ]
  if (arm.governance.extensionNames.length > 0) {
    parts.push(`ext=[${arm.governance.extensionNames.join(',')}]`)
  }
  return parts.join(', ')
}

/** Renders a concise Markdown disclosure block covering host noise fingerprint and ETCSOVG layer diffs. */
function formatEvalManifestMarkdown(manifest: EvalDisclosureManifest): string {
  const { hostFingerprint, armA, armB, pricing } = manifest
  const changedText =
    manifest.changedLayers.length === 0
      ? 'none (A/A identical)'
      : manifest.changedLayers.map((layer) => `\`${layer}\``).join(', ')
  const isolationBadge = manifest.singleVariableIsolated
    ? '**SINGLE-VARIABLE ISOLATED**'
    : '**CONFOUNDED (MULTI-VARIABLE)**'
  const pricingText =
    pricing === null
      ? 'n/a (not specified)'
      : `input \`$${pricing.inputPerMTok.toFixed(2)}\` · cache write \`$${pricing.cacheWritePerMTok.toFixed(2)}\` · cache read \`$${pricing.cacheReadPerMTok.toFixed(2)}\` · output \`$${pricing.outputPerMTok.toFixed(2)}\``

  const lines: string[] = [
    '## Evaluation Disclosure Manifest (ETCSOVG)',
    '',
    `- **Suite Class**: \`${escapeTableCell(manifest.suiteClass)}\` · **Protocol**: \`${escapeTableCell(manifest.protocolLabel)}\` · **Model**: \`${escapeTableCell(manifest.modelId)}\` · **Schedule**: \`${escapeTableCell(manifest.schedule)}\``,
    `- **Pricing (USD / MTok)**: ${pricingText}`,
    `- **Isolation Status**: ${isolationBadge} (changed layers: ${changedText})`,
    `- **Manifest Hash**: \`${formatShortHash(manifest.manifestHash)}\` (Arm A: \`${formatShortHash(armA.configHash)}\` · Arm B: \`${formatShortHash(armB.configHash)}\`)`
  ]

  if (manifest.confoundingRisks.length > 0) {
    lines.push('- **Confounding Risks**:')
    for (const risk of manifest.confoundingRisks) {
      lines.push(`  - ${risk}`)
    }
  }

  const loadText =
    hostFingerprint.loadAverage1m === null ? 'n/a' : hostFingerprint.loadAverage1m.toFixed(2)

  lines.push(
    '',
    '### Host Environment Noise Fingerprint',
    '',
    '| Node | OS / Arch | CPUs | Memory (Free / Total) | Load Avg (1m) | Git Revision | Auto Sandbox | Captured At |',
    '| --- | --- | ---: | ---: | ---: | --- | --- | --- |',
    `| \`${escapeTableCell(hostFingerprint.nodeVersion)}\` | \`${escapeTableCell(hostFingerprint.platform)}/${escapeTableCell(hostFingerprint.arch)}\` | ${hostFingerprint.cpuCount} | ${formatGiB(hostFingerprint.freeMemoryBytes)} / ${formatGiB(hostFingerprint.totalMemoryBytes)} GiB | ${loadText} | \`${escapeTableCell(formatGitRevision(hostFingerprint))}\` | \`${hostFingerprint.activeAutoSandbox}\` | \`${escapeTableCell(hostFingerprint.capturedAt)}\` |`,
    '',
    '### ETCSOVG 7-Layer Comparison Matrix',
    '',
    `| Layer | Status | Arm A (\`${escapeTableCell(armA.armId)}\`) | Arm B (\`${escapeTableCell(armB.armId)}\`) | Hash (A -> B) |`,
    '| --- | --- | --- | --- | --- |'
  )

  for (const layer of ETCSOVG_LAYERS) {
    const changed = manifest.layerDiff[layer]
    const status = changed ? '**CHANGED**' : 'unchanged'
    const hashA = formatShortHash(armA.layerHashes[layer])
    const hashB = formatShortHash(armB.layerHashes[layer])
    const hashCell = changed ? `\`${hashA}\` -> \`${hashB}\`` : `\`${hashA}\``
    lines.push(
      `| \`${layer}\` | ${status} | \`${escapeTableCell(summarizeLayer(armA, layer))}\` | \`${escapeTableCell(summarizeLayer(armB, layer))}\` | ${hashCell} |`
    )
  }

  return lines.join('\n')
}

export {
  buildEvalDisclosureManifest,
  captureHostEnvironmentFingerprint,
  discloseEvalArm,
  ETCSOVG_LAYERS,
  fingerprintEvalConfig,
  formatEvalManifestMarkdown,
  type BuildEvalDisclosureManifestOptions,
  type DiscloseEvalArmOptions,
  type EtcsovgApprovalPolicyDisclosure,
  type EtcsovgArmDisclosure,
  type EtcsovgAutoCompactionDisclosure,
  type EtcsovgContextLayer,
  type EtcsovgExecutionLayer,
  type EtcsovgGovernanceLayer,
  type EtcsovgLayerName,
  type EtcsovgObservabilityLayer,
  type EtcsovgSchedulingLayer,
  type EtcsovgToolLayer,
  type EtcsovgVerificationLayer,
  type EvalDisclosureManifest,
  type EvalHostEnvironmentFingerprint
}
