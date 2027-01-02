import { isDeepStrictEqual } from 'node:util'

import {
  type ActiveBashSandbox,
  type AgentSessionApprovalPolicy,
  type AgentSessionAutoCompactionOptions,
  type LocalBashSandboxMode,
  resolveActiveBashSandbox
} from '@mico/coding-agent'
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
  EvalArm,
  EvalCostPricing,
  EvalDisclosureManifest,
  EvalHostEnvironmentFingerprint,
  EvalScenario,
  EvalSubagentOptions
} from '../contracts'
import {
  type CanonicalJsonObject,
  type CanonicalJsonValue,
  fingerprintEvalConfig,
  sha256Hex
} from '../shared/hash'
import { captureHostEnvironmentFingerprint } from './host-fingerprint'
import { resolveTrialConfig, type TrialDefaults } from './trial-config'

const ETCSOVG_LAYERS = [
  'execution',
  'tool',
  'context',
  'scheduling',
  'observability',
  'verification',
  'governance'
] as const satisfies readonly EtcsovgLayerName[]

const SCENARIO_LAYERS = ['tool', 'context', 'governance'] as const

type EtcsovgLayerHashes = Readonly<Record<EtcsovgLayerName, string>>
type EtcsovgLayerDiff = Readonly<Record<EtcsovgLayerName, boolean>>
type MutableEtcsovgLayerExtensionLists = Record<EtcsovgLayerName, string[]>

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
  readonly pricing?: EvalCostPricing
  readonly schedule?: string
  readonly suiteClass?: string
  readonly hostFingerprint?: EvalHostEnvironmentFingerprint
}

const KNOWN_EXTENSION_LAYERS = new Map<string, EtcsovgLayerName>([
  ['local-context-snapshot', 'context'],
  ['edit-feedback-and-breaker', 'tool'],
  ['reasoning-sandwich', 'scheduling'],
  ['pre-completion-verification-gate', 'verification'],
  ['l3-spec-critic', 'verification'],
  ['spec-critic', 'verification']
])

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

function emptyStringList(): string[] {
  return []
}

/** Decomposes an `EvalArm` into deterministic, SHA-256 hashed ETCSOVG layer disclosures. */
function discloseEvalArm(arm: EvalArm, options: DiscloseEvalArmOptions = {}): EtcsovgArmDisclosure {
  const extensionsByLayer = {
    execution: emptyStringList(),
    tool: emptyStringList(),
    context: emptyStringList(),
    scheduling: emptyStringList(),
    observability: emptyStringList(),
    verification: emptyStringList(),
    governance: emptyStringList()
  } satisfies MutableEtcsovgLayerExtensionLists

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

  const layerHashes = {
    execution: fingerprintEvalConfig(execution),
    tool: fingerprintEvalConfig(tool),
    context: fingerprintEvalConfig(context),
    scheduling: fingerprintEvalConfig(scheduling),
    observability: fingerprintEvalConfig(observability),
    verification: fingerprintEvalConfig(verification),
    governance: fingerprintEvalConfig(governance)
  } satisfies EtcsovgLayerHashes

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
  const hostFingerprint = options.hostFingerprint ?? captureHostEnvironmentFingerprint()

  const effectiveModelA = options.armA.modelId ?? options.modelId
  const effectiveModelB = options.armB.modelId ?? options.modelId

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
      protocolLabel: options.protocolLabel,
      modelId: effectiveModelA
    },
    options.scenarios
  )
  const armB = discloseSuiteArm(
    options.armB,
    {
      ...defaults,
      protocolLabel: options.protocolLabel,
      modelId: effectiveModelB
    },
    options.scenarios
  )

  const layerDiff = {
    execution: armA.layerHashes.execution !== armB.layerHashes.execution,
    tool: armA.layerHashes.tool !== armB.layerHashes.tool,
    context: armA.layerHashes.context !== armB.layerHashes.context,
    scheduling: armA.layerHashes.scheduling !== armB.layerHashes.scheduling,
    observability: armA.layerHashes.observability !== armB.layerHashes.observability,
    verification: armA.layerHashes.verification !== armB.layerHashes.verification,
    governance: armA.layerHashes.governance !== armB.layerHashes.governance
  } satisfies EtcsovgLayerDiff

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
    armA.execution.hasDynamicExtensionFactory && options.armA.declaredExtensions === undefined
  const armBHasUndeclaredFactory =
    armB.execution.hasDynamicExtensionFactory && options.armB.declaredExtensions === undefined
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

export {
  type BuildEvalDisclosureManifestOptions,
  buildEvalDisclosureManifest,
  type DiscloseEvalArmOptions,
  discloseEvalArm,
  discloseSuiteArm,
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
  SCENARIO_LAYERS
}
