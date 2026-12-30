import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { arch, cpus, freemem, loadavg, platform, totalmem } from 'node:os'
import { isDeepStrictEqual } from 'node:util'

import {
  type ActiveBashSandbox,
  type AgentSessionApprovalPolicy,
  type AgentSessionAutoCompactionOptions,
  type LocalBashSandboxMode,
  resolveActiveBashSandbox
} from '@mico/agent-runtime'
import { resolveTrialConfig, type TrialDefaults } from './trial-config'
import type { EvalArm, EvalCostPricing, EvalScenario, EvalSubagentOptions } from './types'
import type {
  EtcsovgApprovalPolicyDisclosure,
  EtcsovgArmDisclosure,
  EtcsovgAutoCompactionDisclosure,
  EtcsovgContextLayer,
  EtcsovgExecutionLayer,
  EtcsovgGovernanceLayer,
  EtcsovgLayerName,
  EtcsovgObservabilityLayer,
  EtcsovgSchedulingLayer,
  EtcsovgSubagentDisclosure,
  EtcsovgToolLayer,
  EtcsovgVerificationLayer,
  EvalDisclosureManifest,
  EvalHostEnvironmentFingerprint
} from './types/manifest'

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
] as const satisfies readonly EtcsovgLayerName[]

type CanonicalJsonPrimitive = string | number | boolean | null
type CanonicalJsonObject = { readonly [key: string]: CanonicalJsonValue }
type CanonicalJsonValue =
  CanonicalJsonPrimitive | readonly CanonicalJsonValue[] | CanonicalJsonObject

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

interface DiscloseEvalArmOptions extends TrialDefaults {
  readonly scenario?: EvalScenario
  readonly protocolLabel?: string
  readonly modelId?: string
  readonly schedule?: string
  readonly activeAutoSandbox?: ActiveBashSandbox
  /** Static extension names declared for dynamic `createExtensions` factories. */
  readonly declaredExtensions?: readonly string[]
}

interface BuildEvalDisclosureManifestOptions extends TrialDefaults {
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
  readonly pricing?: EvalCostPricing
  readonly schedule?: string
  readonly suiteClass?: string
  readonly hostFingerprint?: EvalHostEnvironmentFingerprint
  /** Working directory used when capturing `hostFingerprint` automatically. */
  readonly cwd?: string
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
  value:
    | EvalScenario
    | Pick<EvalSubagentOptions, 'profiles'>
    | Pick<EvalArm, 'faultRules'>
    | Readonly<Record<string, CanonicalJsonValue | EvalArm | undefined>>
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

function normalizeSubagentOptions(
  options: EvalSubagentOptions | undefined
): EtcsovgSubagentDisclosure | null {
  if (options === undefined) return null
  return {
    enabled: options.enabled,
    ...(options.profiles && {
      profilesSha256: fingerprintEvalConfig({ profiles: options.profiles })
    }),
    ...(options.foregroundOnly !== undefined && { foregroundOnly: options.foregroundOnly }),
    ...(options.managedDelegation !== undefined && {
      managedDelegation: options.managedDelegation
    }),
    ...(options.coordination !== undefined && { coordination: options.coordination }),
    ...(options.turnLimits !== undefined && { turnLimits: options.turnLimits }),
    maxDelegationDepth: options.maxDelegationDepth ?? null,
    maxActiveWorkers: options.maxActiveWorkers ?? null,
    allowFork: options.allowFork ?? null
  }
}

function normalizeAutoCompaction(
  options: AgentSessionAutoCompactionOptions | undefined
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
  approval: AgentSessionApprovalPolicy | undefined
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

  for (const extension of arm.createExtensions ? [] : (arm.extensions ?? [])) {
    addExtensionName(extension.name)
  }
  for (const declaredName of options.declaredExtensions ?? arm.declaredExtensions ?? []) {
    addExtensionName(declaredName)
  }

  const config = resolveTrialConfig(arm, options, options.scenario)
  const requestedSandbox = config.sandbox
  const resolvedSandbox = resolveDisclosedSandbox(requestedSandbox, options.activeAutoSandbox)

  const execution: EtcsovgExecutionLayer = {
    protocolLabel: options.protocolLabel ?? 'unspecified',
    modelId: options.modelId ?? arm.modelId ?? 'unspecified',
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
    toolProfile: config.toolProfile,
    codeMode: config.codeMode ?? null,
    subagents: normalizeSubagentOptions(config.subagents),
    ...(config.faultRules?.length && {
      faultRulesSha256: fingerprintEvalConfig({ faultRules: config.faultRules })
    }),
    extensionNames: extensionsByLayer.tool
  }

  const context: EtcsovgContextLayer = {
    promptPreset: arm.promptPreset ?? 'standard',
    cacheRetention: config.cacheRetention,
    enableObservations: arm.enableObservations ?? null,
    applicationInputBudgetTokens: arm.applicationInputBudgetTokens ?? null,
    autoCompaction: normalizeAutoCompaction(arm.autoCompaction),
    discoverGuidance: config.discoverGuidance,
    discoverSkills: config.discoverSkills,
    appendSystemPromptSha256:
      arm.appendSystemPrompt !== undefined && arm.appendSystemPrompt.length > 0
        ? sha256Hex(arm.appendSystemPrompt)
        : null,
    appendSystemPromptLength: arm.appendSystemPrompt?.length ?? 0,
    extensionNames: extensionsByLayer.context
  }

  const scheduling: EtcsovgSchedulingLayer = {
    maxSteps: config.maxSteps ?? null,
    trialTimeoutMs: options.trialTimeoutMs ?? null,
    stepStallTimeoutMs: config.stepStallTimeoutMs ?? null,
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
    approval: normalizeApprovalPolicy(config.approval),
    requestedSandbox,
    resolvedSandbox,
    denyNetwork: config.denyNetwork,
    sandboxFailClosed: config.sandboxFailClosed,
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

const SCENARIO_LAYERS = ['tool', 'context', 'governance'] as const

/** A mixed suite can inherit different settings for each scenario. Keep identical layers once. */
function discloseSuiteArm(
  arm: EvalArm,
  options: DiscloseEvalArmOptions,
  scenarios?: readonly EvalScenario[]
): EtcsovgArmDisclosure {
  if (!scenarios?.length) return discloseEvalArm(arm, options)
  const variants = scenarios.map((scenario) => ({
    id: scenario.id,
    disclosure: discloseEvalArm(arm, { ...options, scenario })
  }))
  const first = variants[0].disclosure
  if (variants.every(({ disclosure }) => disclosure.configHash === first.configHash)) return first

  const layerHashes = { ...first.layerHashes }
  for (const layer of SCENARIO_LAYERS) {
    if (
      variants.every(({ disclosure }) => disclosure.layerHashes[layer] === first.layerHashes[layer])
    )
      continue
    layerHashes[layer] = fingerprintEvalConfig({
      byScenario: Object.fromEntries(
        variants.map(({ id, disclosure }) => [id, disclosure.layerHashes[layer]])
      )
    })
  }
  const scenarioOverrides = Object.fromEntries(
    variants
      .filter(({ disclosure }) => disclosure.configHash !== first.configHash)
      .map(({ id, disclosure }) => [
        id,
        Object.fromEntries(
          SCENARIO_LAYERS.filter(
            (layer) => disclosure.layerHashes[layer] !== first.layerHashes[layer]
          ).map((layer) => [layer, disclosure[layer]])
        )
      ])
  )
  return {
    ...first,
    scenarioOverrides,
    layerHashes,
    configHash: fingerprintEvalConfig(layerHashes)
  }
}

const DERIVED_SETTINGS = new Set([
  'resolvedSandbox',
  'appendSystemPromptLength',
  'hasVerificationGate',
  'hasSpecCritic',
  'hasDynamicExtensionFactory',
  'dynamicExtensionFactoryName'
])

function changedKeys(left: CanonicalJsonObject, right: CanonicalJsonObject): string[] {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(
    (key) => !DERIVED_SETTINGS.has(key) && !isDeepStrictEqual(left[key], right[key])
  )
}

function layerChanges(a: EtcsovgArmDisclosure, b: EtcsovgArmDisclosure, layer: EtcsovgLayerName) {
  return changedKeys(a[layer], b[layer]).flatMap((key) => {
    // Code Mode and delegation automatically promote the tool profile.
    if (
      key === 'toolProfile' &&
      (a.tool.codeMode !== b.tool.codeMode ||
        !isDeepStrictEqual(a.tool.subagents, b.tool.subagents))
    )
      return []
    if (key === 'extensionNames') {
      const before = a[layer].extensionNames
      const after = b[layer].extensionNames
      const toggles = [...new Set([...before, ...after])].filter(
        (name) => before.includes(name) !== after.includes(name)
      )
      if (toggles.length) return toggles.map((name) => `extensions.${name}`)
    }
    if (key === 'subagents' && a.tool.subagents?.enabled && b.tool.subagents?.enabled) {
      return changedKeys(a.tool.subagents, b.tool.subagents).map((field) => `${key}.${field}`)
    }
    if (
      key === 'autoCompaction' &&
      a.context.autoCompaction?.enabled &&
      b.context.autoCompaction?.enabled
    ) {
      return changedKeys(a.context.autoCompaction, b.context.autoCompaction).map(
        (field) => `${key}.${field}`
      )
    }
    return [key]
  })
}

/** Count independent settings, excluding metadata derived from the same intervention. */
function changedSettings(
  armA: EtcsovgArmDisclosure,
  armB: EtcsovgArmDisclosure,
  layers: readonly EtcsovgLayerName[]
): string[] {
  const settings = new Set<string>()
  const overrides = new Set([
    ...Object.keys(armA.scenarioOverrides ?? {}),
    ...Object.keys(armB.scenarioOverrides ?? {})
  ])
  for (const id of [undefined, ...overrides]) {
    const a = id === undefined ? armA : { ...armA, ...armA.scenarioOverrides?.[id] }
    const b = id === undefined ? armB : { ...armB, ...armB.scenarioOverrides?.[id] }
    for (const layer of layers) {
      for (const key of layerChanges(a, b, layer)) settings.add(`${layer}.${key}`)
    }
  }
  return [...settings]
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

  const effectiveModelA = options.armAModelId ?? options.armA.modelId ?? options.modelId
  const effectiveModelB = options.armBModelId ?? options.armB.modelId ?? options.modelId
  const effectiveProtocolA = options.armAProtocolLabel ?? options.protocolLabel
  const effectiveProtocolB = options.armBProtocolLabel ?? options.protocolLabel

  const defaults = {
    schedule,
    activeAutoSandbox: hostFingerprint.activeAutoSandbox,
    denyNetwork: options.denyNetwork,
    sandboxFailClosed: options.sandboxFailClosed,
    trialTimeoutMs: options.trialTimeoutMs,
    defaultMaxSteps: options.defaultMaxSteps
  }
  const armA = discloseSuiteArm(
    options.armA,
    {
      ...defaults,
      protocolLabel: effectiveProtocolA,
      modelId: effectiveModelA,
      declaredExtensions: options.armADeclaredExtensions
    },
    options.scenarios
  )
  const armB = discloseSuiteArm(
    options.armB,
    {
      ...defaults,
      protocolLabel: effectiveProtocolB,
      modelId: effectiveModelB,
      declaredExtensions: options.armBDeclaredExtensions
    },
    options.scenarios
  )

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
  const settings = changedSettings(armA, armB, changedLayers)
  const harnessChanged = settings.some((key) => key !== 'execution.modelId')
  const modelAndHarnessConfounded = modelChanged && harnessChanged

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
  } else if (settings.length > 1 && !modelAndHarnessConfounded) {
    confoundingRisks.push(`Multiple settings changed in the same layer (${settings.join(', ')}).`)
  }
  const armAHasUndeclaredFactory =
    armA.execution.hasDynamicExtensionFactory &&
    options.armADeclaredExtensions === undefined &&
    options.armA.declaredExtensions === undefined
  const armBHasUndeclaredFactory =
    armB.execution.hasDynamicExtensionFactory &&
    options.armBDeclaredExtensions === undefined &&
    options.armB.declaredExtensions === undefined
  const undeclaredFactory = armAHasUndeclaredFactory || armBHasUndeclaredFactory
  const singleVariableIsolated =
    !undeclaredFactory && changedLayers.length <= 1 && settings.length <= 1
  if (undeclaredFactory) {
    confoundingRisks.push(
      'Dynamic createExtensions factory is present; static manifest hashing cannot decompose dynamically constructed extensions into individual ETCSOVG layers.'
    )
  }
  const sandboxDowngrade = [armA, armB].some((arm) =>
    [arm, ...Object.values(arm.scenarioOverrides ?? {})].some(
      ({ governance }) =>
        governance?.requestedSandbox !== 'none' && governance?.resolvedSandbox === 'none'
    )
  )
  if (sandboxDowngrade) {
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
    changedSettings: settings,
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
    if (arm.tool.faultRulesSha256)
      parts.push(`faultRules=${formatShortHash(arm.tool.faultRulesSha256)}`)
    if (arm.tool.codeMode !== null) {
      parts.push(`codeMode=${arm.tool.codeMode}`)
    }
    if (arm.tool.subagents !== null) {
      const subParts = [`enabled=${String(arm.tool.subagents.enabled)}`]
      if (arm.tool.subagents.profilesSha256) {
        subParts.push(`profiles=${formatShortHash(arm.tool.subagents.profilesSha256)}`)
      }
      if (arm.tool.subagents.foregroundOnly !== undefined) {
        subParts.push(`foregroundOnly=${String(arm.tool.subagents.foregroundOnly)}`)
      }
      if (arm.tool.subagents.managedDelegation !== undefined) {
        subParts.push(`managedDelegation=${String(arm.tool.subagents.managedDelegation)}`)
      }
      if (arm.tool.subagents.coordination !== undefined) {
        subParts.push(`coordination=${String(arm.tool.subagents.coordination)}`)
      }
      if (arm.tool.subagents.turnLimits !== undefined) {
        subParts.push(`turnLimits=${JSON.stringify(arm.tool.subagents.turnLimits)}`)
      }
      if (arm.tool.subagents.maxDelegationDepth !== null) {
        subParts.push(`depth=${arm.tool.subagents.maxDelegationDepth}`)
      }
      if (arm.tool.subagents.maxActiveWorkers !== null) {
        subParts.push(`workers=${arm.tool.subagents.maxActiveWorkers}`)
      }
      if (arm.tool.subagents.allowFork !== null) {
        subParts.push(`fork=${String(arm.tool.subagents.allowFork)}`)
      }
      parts.push(`subagents={${subParts.join(',')}}`)
    }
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
    if (arm.scheduling.trialTimeoutMs != null) {
      parts.push(`trialTimeoutMs=${arm.scheduling.trialTimeoutMs}`)
    }
    if (arm.scheduling.stepStallTimeoutMs != null) {
      parts.push(`stepStallTimeoutMs=${arm.scheduling.stepStallTimeoutMs}`)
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
    `requested netIso=${String(arm.governance.denyNetwork)}`
  ]
  if (arm.governance.sandboxFailClosed !== undefined) {
    parts.push(`requested failClosed=${String(arm.governance.sandboxFailClosed)}`)
  }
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
      ? 'none disclosed'
      : manifest.changedLayers.map((layer) => `\`${layer}\``).join(', ')
  const isolationBadge = manifest.singleVariableIsolated
    ? manifest.changedLayers.length === 0
      ? '**NO DISCLOSED DIFFERENCE**'
      : '**SINGLE-VARIABLE ISOLATED**'
    : (manifest.changedSettings?.length ?? manifest.changedLayers.length) > 1
      ? '**CONFOUNDED (MULTI-VARIABLE)**'
      : '**ISOLATION UNVERIFIED**'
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

  if (manifest.changedSettings?.length) {
    lines.push(
      `- **Changed settings**: ${manifest.changedSettings.map((name) => `\`${escapeTableCell(name)}\``).join(', ')}`
    )
  }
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

  for (const arm of [armA, armB]) {
    if (!arm.scenarioOverrides) continue
    lines.push('', `#### Scenario overrides for \`${escapeTableCell(arm.armId)}\``, '')
    for (const [id, overrides] of Object.entries(arm.scenarioOverrides)) {
      for (const layer of SCENARIO_LAYERS) {
        if (!overrides[layer]) continue
        const summary = summarizeLayer({ ...arm, ...overrides }, layer)
        lines.push(`- \`${escapeTableCell(id)}\` · ${layer} · \`${escapeTableCell(summary)}\``)
      }
    }
  }

  return lines.join('\n')
}

export {
  type BuildEvalDisclosureManifestOptions,
  buildEvalDisclosureManifest,
  captureHostEnvironmentFingerprint,
  type DiscloseEvalArmOptions,
  discloseEvalArm,
  ETCSOVG_LAYERS,
  type EtcsovgApprovalPolicyDisclosure,
  type EtcsovgArmDisclosure,
  type EtcsovgAutoCompactionDisclosure,
  type EtcsovgContextLayer,
  type EtcsovgExecutionLayer,
  type EtcsovgGovernanceLayer,
  type EtcsovgLayerName,
  type EtcsovgObservabilityLayer,
  type EtcsovgSchedulingLayer,
  type EtcsovgSubagentDisclosure,
  type EtcsovgToolLayer,
  type EtcsovgVerificationLayer,
  type EvalDisclosureManifest,
  type EvalHostEnvironmentFingerprint,
  fingerprintEvalConfig,
  formatEvalManifestMarkdown
}
