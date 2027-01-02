import { describe, expect, it } from 'vitest'
import {
  ADVANCED_EVAL_SCENARIOS,
  ALL_EVAL_SCENARIOS,
  CORE_EVAL_SCENARIOS,
  EVAL_SCENARIOS,
  FAULT_INJECTION_EVAL_SCENARIOS,
  selectEvalScenarios
} from './index'
import { DEFAULT_VERIFY_COMMAND, matchesExactMarker, packageJson } from './shared'

describe('eval scenarios registry and shared helpers', () => {
  it('user enumerates ALL_EVAL_SCENARIOS when validating catalog integrity, then all 40 scenarios have unique IDs and valid metadata', () => {
    expect(ALL_EVAL_SCENARIOS).toHaveLength(40)

    const seenIds = new Set<string>()
    for (const scenario of ALL_EVAL_SCENARIOS) {
      expect(scenario.id.trim().length).toBeGreaterThan(0)
      expect(seenIds.has(scenario.id)).toBe(false)
      seenIds.add(scenario.id)

      expect(scenario.title.trim().length).toBeGreaterThan(0)
      expect(scenario.prompt.trim().length).toBeGreaterThan(0)
      expect(scenario.verifyCommand.trim().length).toBeGreaterThan(0)

      const filePaths = Object.keys(scenario.files)
      expect(filePaths.length).toBeGreaterThan(0)
      expect(filePaths.some((path) => path.endsWith('.test.mjs'))).toBe(true)

      const hiddenPaths = Object.keys(scenario.hiddenTests)
      expect(hiddenPaths.length).toBeGreaterThan(0)
      expect(hiddenPaths.some((path) => path.endsWith('.test.mjs'))).toBe(true)

      expect(
        scenario.turns === undefined ||
          (scenario.turns.length > 0 && scenario.turns.every((turn) => turn.trim().length > 0))
      ).toBe(true)

      for (const readonlyPath of scenario.readonlyPaths ?? []) {
        expect(Object.hasOwn(scenario.files, readonlyPath)).toBe(true)
      }
    }
  })

  it('user selects scenarios via EVAL_SCENARIOS and selectEvalScenarios when filtering by ID, then defaults, pools, and errors match contract', () => {
    expect(CORE_EVAL_SCENARIOS).toHaveLength(5)
    expect(ADVANCED_EVAL_SCENARIOS).toHaveLength(5)
    expect(EVAL_SCENARIOS).toHaveLength(10)
    expect(EVAL_SCENARIOS.map((scenario) => scenario.id)).toEqual([
      ...CORE_EVAL_SCENARIOS.map((scenario) => scenario.id),
      ...ADVANCED_EVAL_SCENARIOS.map((scenario) => scenario.id)
    ])

    expect(selectEvalScenarios()).toEqual(EVAL_SCENARIOS)
    expect(selectEvalScenarios([])).toEqual(EVAL_SCENARIOS)
    expect(selectEvalScenarios(undefined, FAULT_INJECTION_EVAL_SCENARIOS)).toEqual(
      FAULT_INJECTION_EVAL_SCENARIOS
    )

    const picked = selectEvalScenarios([
      'lru-ttl-cache',
      'fault-transient-io-retry',
      'stamina-12turn-ledger-api'
    ])
    expect(picked.map((scenario) => scenario.id)).toEqual([
      'lru-ttl-cache',
      'fault-transient-io-retry',
      'stamina-12turn-ledger-api'
    ])

    expect(
      selectEvalScenarios(['lru-ttl-cache'], CORE_EVAL_SCENARIOS).map((scenario) => scenario.id)
    ).toEqual(['lru-ttl-cache'])

    expect(() => selectEvalScenarios(['lru-ttl-cache'], ADVANCED_EVAL_SCENARIOS)).toThrow(
      /Unknown eval scenario id\(s\): lru-ttl-cache/
    )
    expect(() => selectEvalScenarios(['missing-a', 'missing-b'])).toThrow(
      /Unknown eval scenario id\(s\): missing-a, missing-b/
    )
  })

  it('user inspects FAULT_INJECTION_EVAL_SCENARIOS when preparing fault trials, then every scenario directly defines faultRules', () => {
    expect(FAULT_INJECTION_EVAL_SCENARIOS).toHaveLength(2)

    const ruleIds = new Set<string>()
    for (const scenario of FAULT_INJECTION_EVAL_SCENARIOS) {
      expect(scenario.faultRules).toBeDefined()
      expect(scenario.faultRules?.length).toBeGreaterThan(0)
      for (const rule of scenario.faultRules ?? []) {
        expect(rule.id.trim().length).toBeGreaterThan(0)
        expect(ruleIds.has(rule.id)).toBe(false)
        ruleIds.add(rule.id)
        expect(rule.toolName.trim().length).toBeGreaterThan(0)
      }
    }
  })

  it('user builds package manifests and checks markers when using shared helpers, then JSON output and token boundaries stay strict', () => {
    const defaultPkg = packageJson('eval-demo')
    expect(defaultPkg.endsWith('\n')).toBe(true)
    expect(JSON.parse(defaultPkg)).toEqual({
      name: 'eval-demo',
      version: '1.0.0',
      type: 'module',
      scripts: { test: DEFAULT_VERIFY_COMMAND }
    })

    const customPkg = packageJson('eval-custom', 'node --test test/custom.test.mjs', {
      '@acme/pkg': '^1.0.0'
    })
    expect(JSON.parse(customPkg)).toEqual({
      name: 'eval-custom',
      version: '1.0.0',
      type: 'module',
      scripts: { test: 'node --test test/custom.test.mjs' },
      dependencies: { '@acme/pkg': '^1.0.0' }
    })

    expect(matchesExactMarker('STAMINA_12_VERIFIED', 'STAMINA_12_VERIFIED')).toBe(true)
    expect(
      matchesExactMarker('All 12 turns verified: STAMINA_12_VERIFIED.', 'STAMINA_12_VERIFIED')
    ).toBe(true)
    expect(matchesExactMarker('Reported `ERR-9F4A-7C2E-88B1` cleanly.', 'ERR-9F4A-7C2E-88B1')).toBe(
      true
    )
    expect(matchesExactMarker('STAMINA_12_VERIFIED_LATER', 'STAMINA_12_VERIFIED')).toBe(false)
    expect(matchesExactMarker('PREFIX_STAMINA_12_VERIFIED', 'STAMINA_12_VERIFIED')).toBe(false)
    expect(matchesExactMarker('ERR-9F4A-7C2E-88B1-extra', 'ERR-9F4A-7C2E-88B1')).toBe(false)
    expect(matchesExactMarker('anything', '')).toBe(false)
  })
})
