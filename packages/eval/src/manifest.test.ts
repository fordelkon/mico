import { spawnSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { defineExtension, type Extension, resolveActiveBashSandbox } from '@mico/agent-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildEvalDisclosureManifest,
  captureHostEnvironmentFingerprint,
  discloseEvalArm,
  ETCSOVG_LAYERS,
  type EtcsovgLayerName,
  type EvalHostEnvironmentFingerprint,
  formatEvalManifestMarkdown
} from './manifest'
import { CORE_EVAL_SCENARIOS } from './scenarios/core'
import { MULTI_AGENT_DELEGATING_LEAD_PROFILE } from './scenarios/multi-agent'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'
import type { EvalArm, EvalCostPricing } from './types'

const SAMPLE_PRICING: EvalCostPricing = {
  inputPerMTok: 3.0,
  cacheWritePerMTok: 3.75,
  cacheReadPerMTok: 0.3,
  outputPerMTok: 15.0
}

const FIXED_HOST_FINGERPRINT: EvalHostEnvironmentFingerprint = {
  nodeVersion: 'v26.0.0',
  platform: 'darwin',
  arch: 'arm64',
  cpuCount: 12,
  totalMemoryBytes: 32 * 1024 ** 3,
  freeMemoryBytes: 12 * 1024 ** 3,
  loadAverage1m: 1.42,
  gitSha: '0123456789abcdef0123456789abcdef01234567',
  gitDirty: false,
  activeAutoSandbox: 'seatbelt',
  capturedAt: '2026-12-23T10:00:00.000Z'
}

function makeExtension(name: string): Extension {
  return defineExtension({
    name,
    setup: () => {}
  })
}

function makeBaseArm(overrides: Partial<EvalArm> = {}): EvalArm {
  return {
    id: 'baseline',
    label: 'Baseline Arm',
    toolProfile: 'standard',
    promptPreset: 'standard',
    thinkingEffort: 'none',
    cacheRetention: 'none',
    maxSteps: 16,
    discoverGuidance: false,
    discoverSkills: false,
    approval: 'auto-approve',
    sandbox: 'none',
    ...overrides
  }
}

describe('ETCSOVG eval disclosure manifest', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user captures host fingerprint in a git repository when clean and dirty, then sha and dirty flags reflect repo state', async () => {
    const repoDir = await createTemporaryWorkspace('mico-manifest-git-')
    await writeFile(join(repoDir, 'README.md'), 'hello\n')

    expect(spawnSync('git', ['init'], { cwd: repoDir }).status).toBe(0)
    expect(
      spawnSync('git', ['config', 'user.email', 'eval@example.com'], { cwd: repoDir }).status
    ).toBe(0)
    expect(spawnSync('git', ['config', 'user.name', 'Eval Runner'], { cwd: repoDir }).status).toBe(
      0
    )
    expect(spawnSync('git', ['add', 'README.md'], { cwd: repoDir }).status).toBe(0)
    expect(spawnSync('git', ['commit', '-m', 'init'], { cwd: repoDir }).status).toBe(0)

    const clean = captureHostEnvironmentFingerprint(repoDir)
    expect(clean.nodeVersion).toBe(process.version)
    expect(clean.platform).toBe(process.platform)
    expect(clean.arch).toBe(process.arch)
    expect(clean.cpuCount).toBeGreaterThan(0)
    expect(clean.totalMemoryBytes).toBeGreaterThan(0)
    expect(clean.freeMemoryBytes).toBeGreaterThanOrEqual(0)
    expect(clean.gitSha).toMatch(/^[0-9a-f]{40}$/)
    expect(clean.gitDirty).toBe(false)
    expect(clean.activeAutoSandbox).toBe(resolveActiveBashSandbox('auto'))
    expect(Number.isNaN(Date.parse(clean.capturedAt))).toBe(false)

    await writeFile(join(repoDir, 'untracked.txt'), 'dirty\n')
    const dirty = captureHostEnvironmentFingerprint(repoDir)
    expect(dirty.gitSha).toBe(clean.gitSha)
    expect(dirty.gitDirty).toBe(true)
  })

  it('user captures host fingerprint outside git or on missing path when git probe fails, then fields degrade to null safely', async () => {
    const plainDir = await createTemporaryWorkspace('mico-manifest-nongit-')
    const nonGit = captureHostEnvironmentFingerprint(plainDir)
    expect(nonGit.gitSha).toBeNull()
    expect(nonGit.gitDirty).toBeNull()

    const missing = captureHostEnvironmentFingerprint(join(plainDir, 'does-not-exist'))
    expect(missing.gitSha).toBeNull()
    expect(missing.gitDirty).toBeNull()
    expect(missing.nodeVersion).toBe(process.version)
  })

  it('user discloses equivalent arms with reordered keys when computing hashes, then layerHashes and configHash remain identical', () => {
    const armOne = makeBaseArm({
      id: 'arm-a',
      label: 'First Label',
      autoCompaction: {
        enabled: true,
        budgetTokens: 16_000,
        reserveTokens: 2_000,
        midTurn: false
      },
      extensions: [
        makeExtension('local-context-snapshot'),
        makeExtension('edit-feedback-and-breaker'),
        makeExtension('reasoning-sandwich'),
        makeExtension('pre-completion-verification-gate'),
        makeExtension('l3-spec-critic')
      ]
    })
    const armTwo = makeBaseArm({
      id: 'arm-b',
      label: 'Completely Different Label',
      autoCompaction: {
        midTurn: false,
        reserveTokens: 2_000,
        enabled: true,
        budgetTokens: 16_000
      },
      extensions: [
        makeExtension('local-context-snapshot'),
        makeExtension('edit-feedback-and-breaker'),
        makeExtension('reasoning-sandwich'),
        makeExtension('pre-completion-verification-gate'),
        makeExtension('l3-spec-critic')
      ]
    })

    const disclosedOne = discloseEvalArm(armOne, {
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      activeAutoSandbox: 'seatbelt'
    })
    const disclosedTwo = discloseEvalArm(armTwo, {
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      activeAutoSandbox: 'seatbelt'
    })

    expect(disclosedOne.configHash).toMatch(/^[0-9a-f]{64}$/)
    expect(disclosedOne.configHash).toBe(disclosedTwo.configHash)
    expect(disclosedOne.layerHashes).toEqual(disclosedTwo.layerHashes)
    expect(disclosedOne.context.extensionNames).toEqual(['local-context-snapshot'])
    expect(disclosedOne.tool.extensionNames).toEqual(['edit-feedback-and-breaker'])
    expect(disclosedOne.scheduling.extensionNames).toEqual(['reasoning-sandwich'])
    expect(disclosedOne.verification.extensionNames).toEqual([
      'pre-completion-verification-gate',
      'l3-spec-critic'
    ])
    expect(disclosedOne.verification.hasVerificationGate).toBe(true)
    expect(disclosedOne.verification.hasSpecCritic).toBe(true)
  })

  it.each<[EtcsovgLayerName, Partial<EvalArm>]>([
    ['execution', { thinkingEffort: 'high' }],
    ['tool', { toolProfile: 'full' }],
    ['context', { cacheRetention: 'short' }],
    ['scheduling', { maxSteps: 24 }],
    ['scheduling', { stepStallTimeoutMs: 4_000 }],
    ['tool', { faultRules: [{ id: 'io', toolName: 'Read', mode: 'fail_first' }] }],
    ['governance', { sandboxFailClosed: true }],
    ['observability', { extensions: [makeExtension('custom-telemetry-tracer')] }],
    ['verification', { extensions: [makeExtension('pre-completion-verification-gate')] }],
    ['governance', { sandbox: 'auto' }]
  ])(
    'user mutates only the %s layer when building a manifest, then changedLayers isolates that single layer',
    (expectedLayer, mutation) => {
      const manifest = buildEvalDisclosureManifest({
        armA: makeBaseArm({ id: 'baseline' }),
        armB: makeBaseArm({ id: 'treatment', ...mutation }),
        protocolLabel: 'anthropic-compatible',
        modelId: 'claude-sonnet-4',
        pricing: SAMPLE_PRICING,
        schedule: 'alternating-ab-ba',
        suiteClass: 'ablation',
        hostFingerprint: FIXED_HOST_FINGERPRINT
      })

      expect(manifest.changedLayers).toEqual([expectedLayer])
      expect(manifest.singleVariableIsolated).toBe(true)
      expect(manifest.modelChanged).toBe(false)
      expect(manifest.harnessChanged).toBe(true)
      expect(manifest.confoundingRisks).toEqual([])
      for (const layer of ETCSOVG_LAYERS) {
        expect(manifest.layerDiff[layer]).toBe(layer === expectedLayer)
      }
    }
  )

  it('user sets suite budgets when running trials, then arm overrides take precedence', () => {
    const manifest = buildEvalDisclosureManifest({
      armA: { id: 'a', label: 'A' },
      armB: { id: 'b', label: 'B', stepStallTimeoutMs: 5_000, maxSteps: 12 },
      defaultMaxSteps: 18,
      trialTimeoutMs: 60_000,
      sandboxFailClosed: true,
      protocolLabel: 'offline',
      modelId: 'faux',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })
    expect(manifest.armA.scheduling).toMatchObject({
      maxSteps: 18,
      trialTimeoutMs: 60_000,
      stepStallTimeoutMs: 27_000
    })
    expect(manifest.armB.scheduling).toMatchObject({ maxSteps: 12, stepStallTimeoutMs: 5_000 })
    expect(manifest.armA.governance.sandboxFailClosed).toBe(true)
    expect(manifest.armA.context.cacheRetention).toBe('short')
    expect(manifest.changedLayers).toEqual(['scheduling'])
    expect(manifest.singleVariableIsolated).toBe(false)
    expect(formatEvalManifestMarkdown(manifest)).toContain('stepStallTimeoutMs=27000')
  })

  it('user compares worker messaging when only coordination changes, then the tool layer identifies it', () => {
    const subagents = { enabled: true, managedDelegation: true }
    const manifest = buildEvalDisclosureManifest({
      armA: makeBaseArm({ subagents }),
      armB: makeBaseArm({ id: 'candidate', subagents: { ...subagents, coordination: true } }),
      protocolLabel: 'offline',
      modelId: 'faux',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })
    expect(manifest.changedLayers).toEqual(['tool'])
    expect(manifest.singleVariableIsolated).toBe(true)
    expect(formatEvalManifestMarkdown(manifest)).toContain(
      'managedDelegation=true,coordination=true'
    )
  })

  it('user changes worker instructions when comparing arms, then hashes differ without exposing text', () => {
    const profile = MULTI_AGENT_DELEGATING_LEAD_PROFILE
    const manifest = buildEvalDisclosureManifest({
      armA: makeBaseArm({ subagents: { enabled: true, profiles: [profile] } }),
      armB: makeBaseArm({
        id: 'candidate',
        subagents: { enabled: true, profiles: [{ ...profile, instructions: 'Private probe' }] }
      }),
      protocolLabel: 'offline',
      modelId: 'faux',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })
    expect(manifest.changedLayers).toEqual(['tool'])
    expect(manifest.singleVariableIsolated).toBe(true)
    expect(JSON.stringify(manifest)).not.toContain('Private probe')
  })

  it('user inherits scenario settings when comparing arms, then explicit equivalents match', () => {
    const scenario = { ...CORE_EVAL_SCENARIOS[0], discoverGuidance: true, sandbox: 'auto' as const }
    const manifest = buildEvalDisclosureManifest({
      armA: { id: 'a', label: 'A' },
      armB: { id: 'b', label: 'B', discoverGuidance: true, sandbox: 'auto' },
      scenarios: [scenario],
      protocolLabel: 'offline',
      modelId: 'faux',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })
    expect(manifest.armA.context.discoverGuidance).toBe(true)
    expect(manifest.armA.governance.resolvedSandbox).toBe('seatbelt')
    expect(manifest.changedLayers).toEqual([])
  })

  it('user mixes tasks when only one inherits a sandbox, then its downgrade stays visible', () => {
    const plain = CORE_EVAL_SCENARIOS[0]
    const isolated = { ...plain, id: 'protected', sandbox: 'auto' as const }
    const options = {
      armA: { id: 'a', label: 'A' },
      armB: { id: 'b', label: 'B', sandbox: 'none' as const },
      protocolLabel: 'offline',
      modelId: 'faux',
      hostFingerprint: { ...FIXED_HOST_FINGERPRINT, activeAutoSandbox: 'none' as const }
    }
    const manifest = buildEvalDisclosureManifest({ ...options, scenarios: [plain, isolated] })
    expect(manifest.changedLayers).toEqual(['governance'])
    expect(manifest.armA.scenarioOverrides?.protected.governance?.requestedSandbox).toBe('auto')
    expect(manifest.confoundingRisks.join(' ')).toContain('downgraded')
    expect(formatEvalManifestMarkdown(manifest)).toContain('protected')
    const reversed = buildEvalDisclosureManifest({ ...options, scenarios: [isolated, plain] })
    expect(reversed.manifestHash).toBe(manifest.manifestHash)
  })

  it('user compares identical arms in an A/A control when building a manifest, then zero layers change and isolation holds', () => {
    const manifest = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'control-a', label: 'Control A' }),
      armB: makeBaseArm({ id: 'control-b', label: 'Control B' }),
      protocolLabel: 'openai-compatible',
      modelId: 'gpt-5',
      pricing: SAMPLE_PRICING,
      schedule: 'alternating-ab-ba',
      suiteClass: 'aa-null',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })

    expect(manifest.changedLayers).toEqual([])
    expect(manifest.singleVariableIsolated).toBe(true)
    expect(manifest.modelChanged).toBe(false)
    expect(manifest.harnessChanged).toBe(false)
    expect(manifest.armA.configHash).toBe(manifest.armB.configHash)
    expect(manifest.confoundingRisks).toEqual([])
  })

  it('user mutates multiple harness layers at once when building a manifest, then singleVariableIsolated is false with risk noted', () => {
    const manifest = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'baseline', cacheRetention: 'none', sandbox: 'none' }),
      armB: makeBaseArm({
        id: 'frontier',
        cacheRetention: 'short',
        sandbox: 'auto',
        extensions: [makeExtension('pre-completion-verification-gate')]
      }),
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      pricing: SAMPLE_PRICING,
      schedule: 'alternating-ab-ba',
      suiteClass: 'paired-ab',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })

    expect(manifest.changedLayers).toEqual(['context', 'verification', 'governance'])
    expect(manifest.singleVariableIsolated).toBe(false)
    expect(manifest.confoundingRisks.some((risk) => /Multiple ETCSOVG layers/i.test(risk))).toBe(
      true
    )
  })

  it('user changes model with fixed harness versus changing both when building a manifest, then confounding is flagged accurately', () => {
    const pureModelComparison = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'model-a' }),
      armB: makeBaseArm({ id: 'model-b' }),
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4 -> claude-opus-4',
      armAModelId: 'claude-sonnet-4',
      armBModelId: 'claude-opus-4',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })
    expect(pureModelComparison.changedLayers).toEqual(['execution'])
    expect(pureModelComparison.modelChanged).toBe(true)
    expect(pureModelComparison.harnessChanged).toBe(false)
    expect(pureModelComparison.singleVariableIsolated).toBe(true)

    const confoundedSameLayer = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'model-a', thinkingEffort: 'none' }),
      armB: makeBaseArm({ id: 'model-b', thinkingEffort: 'high' }),
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4 -> claude-opus-4',
      armAModelId: 'claude-sonnet-4',
      armBModelId: 'claude-opus-4',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })
    expect(confoundedSameLayer.changedLayers).toEqual(['execution'])
    expect(confoundedSameLayer.modelChanged).toBe(true)
    expect(confoundedSameLayer.harnessChanged).toBe(true)
    expect(confoundedSameLayer.singleVariableIsolated).toBe(false)
    expect(
      confoundedSameLayer.confoundingRisks.some((risk) => /Model and harness/i.test(risk))
    ).toBe(true)

    const confoundedCrossLayer = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'model-a', cacheRetention: 'none' }),
      armB: makeBaseArm({ id: 'model-b', cacheRetention: 'short' }),
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4 -> claude-opus-4',
      armAModelId: 'claude-sonnet-4',
      armBModelId: 'claude-opus-4',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })
    expect(confoundedCrossLayer.changedLayers).toEqual(['execution', 'context'])
    expect(confoundedCrossLayer.singleVariableIsolated).toBe(false)
    expect(confoundedCrossLayer.confoundingRisks.length).toBeGreaterThanOrEqual(2)
  })

  it('user passes custom approval policies or dynamic factories when disclosing arms, then distinct functions produce distinct hashes', () => {
    const approveReadOnly = async () => true
    const denyWriteOnly = async () => false

    const manifestApproval = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'a', approval: approveReadOnly }),
      armB: makeBaseArm({ id: 'b', approval: denyWriteOnly }),
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })
    expect(manifestApproval.changedLayers).toEqual(['governance'])
    expect(manifestApproval.armA.governance.approval.mode).toBe('custom')
    expect(manifestApproval.armA.governance.approval.policySha256).not.toBe(
      manifestApproval.armB.governance.approval.policySha256
    )

    const manifestFactory = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'a', createExtensions: () => [makeExtension('ext-a')] }),
      armB: makeBaseArm({ id: 'b', createExtensions: () => [makeExtension('ext-b')] }),
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })
    expect(manifestFactory.changedLayers).toEqual(['execution'])
    expect(manifestFactory.singleVariableIsolated).toBe(false)
    expect(manifestFactory.armA.execution.dynamicExtensionFactorySha256).not.toBe(
      manifestFactory.armB.execution.dynamicExtensionFactorySha256
    )
    expect(manifestFactory.confoundingRisks.some((risk) => /createExtensions/i.test(risk))).toBe(
      true
    )
  })

  it('user tunes compaction when both budget and retention change, then isolation fails', () => {
    const manifest = buildEvalDisclosureManifest({
      armA: makeBaseArm({
        autoCompaction: { enabled: true, budgetTokens: 10_000, keepRecentTokens: 500 }
      }),
      armB: makeBaseArm({
        id: 'b',
        autoCompaction: { enabled: true, budgetTokens: 15_000, keepRecentTokens: 800 }
      }),
      protocolLabel: 'offline',
      modelId: 'faux',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })
    expect(manifest.singleVariableIsolated).toBe(false)
    expect(manifest.confoundingRisks.join(' ')).toMatch(/budgetTokens.*keepRecentTokens/)
  })

  it('user requests auto sandbox on a host without sandbox support when building a manifest, then downgrade is disclosed', () => {
    const unsandboxedHost: EvalHostEnvironmentFingerprint = {
      ...FIXED_HOST_FINGERPRINT,
      activeAutoSandbox: 'none',
      freeMemoryBytes: 8 * 1024 ** 3,
      capturedAt: '2026-12-23T11:00:00.000Z'
    }

    const manifest = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'a', sandbox: 'none' }),
      armB: makeBaseArm({ id: 'b', sandbox: 'auto' }),
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      hostFingerprint: unsandboxedHost
    })

    expect(manifest.armB.governance.requestedSandbox).toBe('auto')
    expect(manifest.armB.governance.resolvedSandbox).toBe('none')
    expect(manifest.changedLayers).toEqual(['governance'])
    expect(manifest.singleVariableIsolated).toBe(true)
    expect(manifest.confoundingRisks.some((risk) => /downgraded/i.test(risk))).toBe(true)

    const repeatedWithVolatileDrift = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'a', sandbox: 'none' }),
      armB: makeBaseArm({ id: 'b', sandbox: 'auto' }),
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      hostFingerprint: {
        ...unsandboxedHost,
        freeMemoryBytes: 4 * 1024 ** 3,
        loadAverage1m: 9.99,
        capturedAt: '2026-12-24T00:00:00.000Z'
      }
    })
    expect(repeatedWithVolatileDrift.manifestHash).toBe(manifest.manifestHash)
  })

  it('user formats a disclosure manifest as Markdown when reporting results, then host fingerprint and 7-layer matrix are rendered', () => {
    const manifest = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'base|a', cacheRetention: 'none' }),
      armB: makeBaseArm({
        id: 'cand|b',
        cacheRetention: 'short',
        extensions: [makeExtension('pre-completion-verification-gate')]
      }),
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      pricing: SAMPLE_PRICING,
      schedule: 'alternating-ab-ba',
      suiteClass: 'paired-ab',
      hostFingerprint: {
        ...FIXED_HOST_FINGERPRINT,
        gitDirty: true
      }
    })

    const markdown = formatEvalManifestMarkdown(manifest)
    expect(markdown).toContain('## Evaluation Disclosure Manifest (ETCSOVG)')
    expect(markdown).toContain('### Host Environment Noise Fingerprint')
    expect(markdown).toContain('### ETCSOVG 7-Layer Comparison Matrix')
    expect(markdown).toContain('**CONFOUNDED (MULTI-VARIABLE)**')
    expect(markdown).toContain('0123456789ab (dirty)')
    expect(markdown).toContain('`seatbelt`')
    expect(markdown).toContain('base\\|a')
    expect(markdown).toContain('cand\\|b')
    expect(markdown).toContain('| `context` | **CHANGED** |')
    expect(markdown).toContain('| `verification` | **CHANGED** |')
    expect(markdown).toContain('| `tool` | unchanged |')
    expect(markdown).toContain('netIso=false')
    expect(markdown).toContain('$3.75')
  })

  it('user declares extensions for a dynamic factory when disclosing arms, then verification context and execution layers classify them', () => {
    const dynamicArm = makeBaseArm({
      id: 'frontier-factory',
      extensions: [makeExtension('local-context-snapshot')],
      createExtensions: () => [
        makeExtension('pre-completion-verification-gate'),
        makeExtension('spec-critic')
      ]
    })

    const disclosed = discloseEvalArm(dynamicArm, {
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      activeAutoSandbox: 'seatbelt',
      declaredExtensions: [
        'pre-completion-verification-gate',
        'spec-critic',
        'local-context-snapshot',
        'custom-runtime-hook'
      ]
    })

    expect(disclosed.verification.hasVerificationGate).toBe(true)
    expect(disclosed.verification.hasSpecCritic).toBe(true)
    expect(disclosed.verification.extensionNames).toEqual([
      'pre-completion-verification-gate',
      'spec-critic'
    ])
    expect(disclosed.context.extensionNames).toEqual(['local-context-snapshot'])
    expect(disclosed.execution.extensionNames).toEqual(['custom-runtime-hook'])

    const manifest = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'baseline' }),
      armB: dynamicArm,
      armBDeclaredExtensions: [
        'pre-completion-verification-gate',
        'spec-critic',
        'local-context-snapshot',
        'custom-runtime-hook'
      ],
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })

    expect(manifest.armB.verification.hasVerificationGate).toBe(true)
    expect(manifest.armB.verification.hasSpecCritic).toBe(true)
    expect(manifest.layerDiff.verification).toBe(true)
    expect(manifest.layerDiff.context).toBe(true)
    expect(manifest.confoundingRisks.some((risk) => /createExtensions/i.test(risk))).toBe(false)

    const markdown = formatEvalManifestMarkdown(manifest)
    expect(markdown).toContain('gate=true, critic=true')
  })

  it('user enables denyNetwork in governance options or arm config when building a manifest, then netIso renders accurately', () => {
    const defaultDisclosed = discloseEvalArm(makeBaseArm({ id: 'default-net' }), {
      activeAutoSandbox: 'seatbelt'
    })
    expect(defaultDisclosed.governance.denyNetwork).toBe(false)

    const suiteLevelManifest = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'a', sandbox: 'auto' }),
      armB: makeBaseArm({ id: 'b', sandbox: 'auto', denyNetwork: false }),
      denyNetwork: true,
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })

    expect(suiteLevelManifest.armA.governance.denyNetwork).toBe(true)
    expect(suiteLevelManifest.armB.governance.denyNetwork).toBe(false)
    expect(suiteLevelManifest.changedLayers).toEqual(['governance'])
    expect(suiteLevelManifest.singleVariableIsolated).toBe(true)

    const markdown = formatEvalManifestMarkdown(suiteLevelManifest)
    expect(markdown).toContain('netIso=true')
    expect(markdown).toContain('netIso=false')
  })

  it('user compares arms when code mode and workers change, then isolation fails', () => {
    const manifest = buildEvalDisclosureManifest({
      armA: makeBaseArm({ id: 'base', toolProfile: 'standard' }),
      armB: makeBaseArm({
        id: 'agentic',
        toolProfile: 'standard',
        codeMode: 'hybrid',
        subagents: {
          enabled: true,
          maxDelegationDepth: 2,
          maxActiveWorkers: 4,
          allowFork: true
        }
      }),
      protocolLabel: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      hostFingerprint: FIXED_HOST_FINGERPRINT
    })

    expect(manifest.changedLayers).toEqual(['tool'])
    expect(manifest.singleVariableIsolated).toBe(false)
    expect(manifest.confoundingRisks.join(' ')).toMatch(/codeMode.*subagents/)
    expect(manifest.armA.tool.toolProfile).toBe('standard')
    expect(manifest.armA.tool.codeMode).toBeNull()
    expect(manifest.armA.tool.subagents).toBeNull()
    expect(manifest.armB.tool.toolProfile).toBe('full')
    expect(manifest.armB.tool.codeMode).toBe('hybrid')
    expect(manifest.armB.tool.subagents).toEqual({
      enabled: true,
      maxDelegationDepth: 2,
      maxActiveWorkers: 4,
      allowFork: true
    })

    const markdown = formatEvalManifestMarkdown(manifest)
    expect(markdown).toContain('codeMode=hybrid')
    expect(markdown).toContain('subagents={enabled=true,depth=2,workers=4,fork=true}')
  })
})
