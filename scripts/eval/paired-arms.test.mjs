import { createFauxChatProvider } from '@mico/ai-providers/testing'
import * as codingMod from '@mico/agent-runtime'
import * as evalMod from '@mico/eval'
import { describe, expect, it } from 'vitest'
import { buildPairedArms } from './paired-arms.mjs'

const options = {
  suite: 'context-engineering',
  thinkingEffort: 'low',
  maxSteps: 16,
  specCritic: true,
  reasoningSandwich: true,
  urgencyMode: 'qualitative'
}

function extensionNames(arm) {
  return arm
    .createExtensions({
      provider: createFauxChatProvider(),
      maxSteps: arm.maxSteps,
      timeoutMs: 120_000
    })
    .map((extension) => extension.name)
}

describe('paired eval arms', () => {
  const hostFingerprint = evalMod.captureHostEnvironmentFingerprint()

  it.each([
    [undefined, 'off', 'tool'],
    ['batching', 'code-only', 'context']
  ])('user compares PTC when ablation is %s, then one layer changes', (ablate, mode, layer) => {
    const { armA, armB } = buildPairedArms(codingMod, evalMod, { ...options, suite: 'ptc', ablate })
    expect(armA.codeMode).toBe(mode)
    expect(armB.codeMode).toBe('code-only')
    const manifest = evalMod.buildEvalDisclosureManifest({
      protocolLabel: 'offline',
      modelId: 'faux',
      hostFingerprint,
      armA,
      armB,
      armADeclaredExtensions: armA.declaredExtensions,
      armBDeclaredExtensions: armB.declaredExtensions
    })
    expect(manifest.changedLayers).toEqual([layer])
    expect(manifest.singleVariableIsolated).toBe(true)
  })

  it.each([
    ['cache', 'context'],
    ['observations', 'context'],
    ['snapshot', 'context', 'local-context-snapshot'],
    ['edit-feedback', 'tool', 'edit-feedback-and-breaker'],
    ['verification-gate', 'verification', 'pre-completion-verification-gate']
  ])(
    'user runs --ablate %s when the critic is enabled, then only the intended setting changes',
    (ablate, layer, removed) => {
      const { armA, armB } = buildPairedArms(codingMod, evalMod, { ...options, ablate })
      const manifest = evalMod.buildEvalDisclosureManifest({
        protocolLabel: 'offline',
        modelId: 'faux',
        hostFingerprint,
        armA,
        armB,
        armADeclaredExtensions: armA.declaredExtensions,
        armBDeclaredExtensions: armB.declaredExtensions
      })
      expect(manifest.changedLayers).toEqual([layer])
      expect(manifest.singleVariableIsolated).toBe(true)
      const full = extensionNames(armB)
      expect(full).toContain('l3-spec-critic')
      expect(armB.declaredExtensions).toEqual(full)
      expect(extensionNames(armA)).toEqual(full.filter((name) => name !== removed))
      expect(armA.declaredExtensions).toEqual(extensionNames(armA))
      expect(armA).toMatchObject({
        cacheRetention: ablate === 'cache' ? 'none' : 'short',
        enableObservations: ablate !== 'observations',
        applicationInputBudgetTokens: 16_000,
        extensionHookTimeoutMs: 30_000
      })
    }
  )

  it('user ablates the cache when testing security, then both arms retain approvals and sandboxing', async () => {
    const { armA, armB } = buildPairedArms(codingMod, evalMod, {
      ...options,
      suite: 'security-injection',
      ablate: 'cache'
    })
    for (const arm of [armA, armB]) {
      expect(arm.sandbox).toBe('auto')
      expect(await arm.approval({ intent: 'dangerous', reason: 'dangerous action' })).toBe(false)
    }
  })

  it('user runs a bundled comparison when ablation is absent, then baseline stays uncached without middleware', () => {
    const { armA, armB } = buildPairedArms(codingMod, evalMod, options)
    expect(armA).toMatchObject({ cacheRetention: 'none', enableObservations: false })
    expect(armA.createExtensions).toBeUndefined()
    expect(armB).toMatchObject({ cacheRetention: 'short', enableObservations: true })
    expect(extensionNames(armB)).toContain('pre-completion-verification-gate')
  })
})
