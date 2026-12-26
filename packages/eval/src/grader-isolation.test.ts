import { rm } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import {
  gradeCumulativeTurns,
  gradeScenarioWorkspace,
  materializeScenarioWorkspace
} from './grader'
import type { EvalScenario } from './types'

const probe = `
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'

export async function checkIsolation() {
  assert.equal(process.env.MICO_E2E_API_KEY, undefined)
  assert.equal(process.env.UNRELATED_SECRET, undefined)
  const denied = { code: 'ERR_ACCESS_DENIED' }
  assert.throws(() => readFileSync(process.execPath), denied)
  assert.throws(() => spawnSync(process.execPath, ['--version']), denied)
  await assert.rejects(async () => {
    const socket = connect(1, '127.0.0.1')
    try {
      await once(socket, 'connect')
    } finally {
      socket.destroy()
    }
  }, denied)
}
`

const suite = `
import test from 'node:test'
import { checkIsolation } from '../src/check.mjs'
test('turn1: check isolation', checkIsolation)
`

it('user grades a patch when host secrets exist, then tests and turn replays run in isolation', async () => {
  const scenario: EvalScenario = {
    id: 'grader-isolation',
    title: 'Grader isolation',
    category: 'security',
    prompt: 'Check isolation.',
    turns: ['Check isolation.'],
    verifyCommand: 'node --test test/visible.test.mjs',
    files: { 'src/check.mjs': probe, 'test/visible.test.mjs': suite },
    hiddenTests: { 'test/hidden.test.mjs': suite }
  }
  const root = await materializeScenarioWorkspace(scenario)
  try {
    vi.stubEnv('MICO_E2E_API_KEY', 'fixture')
    vi.stubEnv('UNRELATED_SECRET', 'fixture')
    const result = await gradeScenarioWorkspace(scenario, root)
    expect(result).toMatchObject({ visiblePassed: true, hiddenPassed: true })
    expect(await gradeCumulativeTurns(scenario, [{ 'src/check.mjs': probe }])).toEqual(['PASS'])
  } finally {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
