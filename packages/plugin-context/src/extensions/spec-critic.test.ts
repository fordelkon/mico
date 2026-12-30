import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { adaptLegacyExtension, type SessionEvent } from '@mico/coding-agent'
import { createKernelTestHarness } from '@mico/coding-agent/testing'
import type { ChatProvider } from '@mico/ai-providers'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import { createSpecCriticExtension } from './spec-critic'

function getContinuationEvents(events: readonly SessionEvent[]) {
  return events.filter((event) => event.type === 'continuation_injected')
}

describe('spec-critic', () => {
  it('user finishes after passing visible tests when SpecCritic spots a defect, then critic injects targeted fix prompt', async () => {
    const criticProvider = createFauxChatProvider({
      responses: [
        fauxResponse(
          JSON.stringify({
            verdict: 'GAP',
            gaps: [
              {
                requirement: 'Handle negative inputs',
                file: 'src/calc.mjs',
                defect: 'Throws on negative numbers instead of adding them.'
              }
            ]
          })
        )
      ]
    })
    const boilerLines = Array.from({ length: 40 }, (_, idx) => `export const line${idx} = ${idx}`)
    const testHarness = await createKernelTestHarness({
      files: {
        'src/calc.mjs': `${boilerLines.join('\n')}\nexport const add = (a, b) => a - b\n`,
        'test/calc.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      plugins: [
        adaptLegacyExtension(
          createSpecCriticExtension({
            provider: criticProvider,
            maxSteps: 10,
            budgetMs: 60_000
          })
        )
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        fauxResponse('First finish.'),
        fauxResponse('Fixed critic gap.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add for positive and negative inputs.')
      expect(result.text).toBe('Fixed critic gap.')
      const criticRequests = criticProvider.getState().requests
      expect(criticRequests).toHaveLength(1)
      const criticPrompt = criticRequests[0]?.messages[1]?.parts[0]
      const criticText = criticPrompt?.type === 'text' ? criticPrompt.text : ''
      expect(criticText).toContain('(unified diff, +1/-1)')
      expect(criticText).not.toContain('export const line0 = 0')
      const continuations = getContinuationEvents(testHarness.events)
      expect(continuations).toHaveLength(1)
      expect(continuations[0].text).toContain('Handle negative inputs')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user calls Edit on escaping symlink when SpecCritic is active, then baseline skips unsafe read and never leaks outside file', async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), 'mico-critic-outside-'))
    await writeFile(join(outsideDir, 'top-secret.txt'), 'OUTSIDE_SECRET_LINE\n', 'utf8')

    const criticPrompts: string[] = []
    const criticProvider = createFauxChatProvider({
      responses: [
        (input) => {
          const text =
            input.messages[1]?.parts[0]?.type === 'text' ? input.messages[1].parts[0].text : ''
          criticPrompts.push(text)
          return fauxResponse('{"verdict":"PASS","gaps":[]}')
        }
      ]
    })

    const testHarness = await createKernelTestHarness({
      files: {
        'test/app.test.mjs': "import test from 'node:test'\ntest('ok', () => {})\n"
      },
      plugins: [
        adaptLegacyExtension(
          createSpecCriticExtension({ provider: criticProvider, preferDiff: true })
        )
      ],
      responses: [
        // Step 1: attempt Edit on escaping symlink -> rejected AND SpecCritic must NOT pre-read outside target.
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'target.txt', old_string: 'OUTSIDE', new_string: 'NOPE' },
            'escape-edit'
          )
        ]),
        // Step 2: remove the symlink and write a legitimate workspace file at the same relative path.
        fauxResponse([
          fauxToolCall('Bash', { command: 'rm -f target.txt' }, 'rm-link'),
          fauxToolCall(
            'Write',
            { file_path: 'target.txt', content: 'SAFE_WORKSPACE_CONTENT\n' },
            'safe-write'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/app.test.mjs' }, 'b1')]),
        fauxResponse('Finished cleanly.')
      ]
    })

    try {
      await symlink(join(outsideDir, 'top-secret.txt'), join(testHarness.cwd, 'target.txt'))
      const result = await testHarness.prompt('Update target.txt safely.')
      expect(result.text).toBe('Finished cleanly.')
      expect(testHarness.getToolTraces()[0]?.isError).toBe(true)
      expect(criticPrompts).toHaveLength(1)
      expect(criticPrompts[0]).toContain('SAFE_WORKSPACE_CONTENT')
      expect(criticPrompts[0]).not.toContain('OUTSIDE_SECRET_LINE')
    } finally {
      await testHarness.cleanup()
      await rm(outsideDir, { recursive: true, force: true })
    }
  })

  it('user aborts a turn while SpecCritic is streaming when cancellation fires, then critic aborts immediately without plugin error', async () => {
    let criticAborted = false
    let criticStartedResolve = (): void => {}
    const criticStarted = new Promise<void>((resolve) => {
      criticStartedResolve = resolve
    })
    const hangingCriticProvider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async (input) => {
        criticStartedResolve()
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise((_resolve, reject) => {
                  if (input.signal?.aborted) {
                    criticAborted = true
                    reject(new Error('aborted'))
                    return
                  }
                  input.signal?.addEventListener(
                    'abort',
                    () => {
                      criticAborted = true
                      reject(new Error('aborted'))
                    },
                    { once: true }
                  )
                })
            }
          }
        }
      }
    }

    const pluginErrors: string[] = []
    const testHarness = await createKernelTestHarness({
      files: {
        'src/app.mjs': 'export const ok = 1\n',
        'test/app.test.mjs': "import test from 'node:test'\ntest('ok', () => {})\n"
      },
      onPluginError: (event) => pluginErrors.push(`${event.pluginName}:${event.hook}`),
      plugins: [
        adaptLegacyExtension(
          createSpecCriticExtension({
            provider: hangingCriticProvider,
            criticTimeoutMs: 25_000
          })
        )
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/app.mjs', old_string: 'ok = 1', new_string: 'ok = 2' },
            'valid-edit'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/app.test.mjs' }, 'b1')]),
        fauxResponse('Finished.')
      ]
    })

    try {
      const pendingTurn = testHarness.prompt('Edit app.mjs and finish.')
      await criticStarted
      await testHarness.session.abort()
      const turn = await pendingTurn

      expect(turn.aborted).toBe(true)
      expect(criticAborted).toBe(true)
      expect(pluginErrors).toEqual([])
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user configures a heterogeneous criticProvider when SpecCritic audits a turn, then criticProvider runs instead of fallback provider', async () => {
    const fallbackProvider = createFauxChatProvider({
      responses: [fauxResponse('{"verdict":"PASS","gaps":[]}')]
    })
    const independentCritic = createFauxChatProvider({
      responses: [
        fauxResponse(
          JSON.stringify({
            verdict: 'GAP',
            gaps: [
              {
                requirement: 'Handle zero input',
                file: 'src/calc.mjs',
                defect: 'Zero input returns wrong sign.'
              }
            ]
          })
        )
      ]
    })

    const testHarness = await createKernelTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a - b\n',
        'test/calc.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      plugins: [
        adaptLegacyExtension(
          createSpecCriticExtension({
            provider: fallbackProvider,
            criticProvider: independentCritic,
            maxSteps: 10,
            budgetMs: 60_000
          })
        )
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        fauxResponse('Initial finish.'),
        fauxResponse('Addressed independent critic.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add in src/calc.mjs.')
      expect(result.text).toBe('Addressed independent critic.')
      expect(independentCritic.getState().requests).toHaveLength(1)
      expect(fallbackProvider.getState().requests).toHaveLength(0)
      expect(getContinuationEvents(testHarness.events)).toHaveLength(1)
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user edits files after multiple passing test runs when tree hash changes, then critic re-triggers on new tree and skips unchanged trees', async () => {
    const criticProvider = createFauxChatProvider({
      responses: [
        fauxResponse(
          JSON.stringify({
            verdict: 'GAP',
            gaps: [
              {
                requirement: 'Guard NaN',
                file: 'src/calc.mjs',
                defect: 'Missing NaN guard.'
              }
            ]
          })
        ),
        fauxResponse(
          JSON.stringify({
            verdict: 'GAP',
            gaps: [
              {
                requirement: 'Guard Infinity',
                file: 'src/calc.mjs',
                defect: 'Missing Infinity guard.'
              }
            ]
          })
        ),
        fauxResponse('{"verdict":"PASS","gaps":[]}')
      ]
    })

    const testHarness = await createKernelTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a - b\n',
        'test/calc.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      plugins: [
        adaptLegacyExtension(
          createSpecCriticExtension({
            criticProvider,
            maxAuditsPerTurn: 3,
            maxSteps: 16,
            budgetMs: 60_000
          })
        )
      ],
      responses: [
        // Iteration 1: edit + verify (pass #1)
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        // Iteration 2: edit + verify (pass #2) BEFORE first finish -> old verifyPassCount > 1 would have skipped!
        fauxResponse([
          fauxToolCall(
            'Edit',
            {
              file_path: 'src/calc.mjs',
              old_string: 'export const add = (a, b) => a + b',
              new_string: 'export const add = (a, b) => Number(a) + Number(b)'
            },
            'e2'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b2')]),
        // Finish attempt #1 -> Critic audit #1 fires (GAP)
        fauxResponse('Done round 1.'),
        // Substantive edit -> new tree hash -> verify (pass #3)
        fauxResponse([
          fauxToolCall(
            'Edit',
            {
              file_path: 'src/calc.mjs',
              old_string: 'Number(a) + Number(b)',
              new_string: 'Number.isNaN(a) || Number.isNaN(b) ? 0 : Number(a) + Number(b)'
            },
            'e3'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b3')]),
        // Finish attempt #2 -> Critic audit #2 re-triggers because tree hash changed (GAP)
        fauxResponse('Done round 2.'),
        // Finish attempt #3 WITHOUT changing files -> tree hash equals lastCritiquedTreeSha -> skips despite maxAuditsPerTurn=3!
        fauxResponse('Final answer without further edits.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add in src/calc.mjs.')
      expect(result.text).toBe('Final answer without further edits.')
      expect(criticProvider.getState().requests).toHaveLength(2)
      expect(getContinuationEvents(testHarness.events)).toHaveLength(2)
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user submits numbered requirements when challengeOmissions is enabled, then critic prompt injects an omission challenge checklist', async () => {
    const capturedWithChallenge: string[] = []
    const criticWithChallenge = createFauxChatProvider({
      responses: [
        (input) => {
          const systemText =
            input.messages[0]?.parts[0]?.type === 'text' ? input.messages[0].parts[0].text : ''
          const userText =
            input.messages[1]?.parts[0]?.type === 'text' ? input.messages[1].parts[0].text : ''
          capturedWithChallenge.push(`${systemText}\n---\n${userText}`)
          return fauxResponse('{"verdict":"PASS","gaps":[]}')
        }
      ]
    })

    const taskPrompt = [
      'Implement add(a, b) in src/calc.mjs.',
      'Requirements:',
      '1. Return the arithmetic sum for positive and negative integers.',
      '2. Throw TypeError when either argument is not a finite number.',
      '- Preserve deterministic zero sign for -0 + 0.',
      '```txt',
      '1. Fenced example line must not be extracted as a requirement.',
      '```'
    ].join('\n')

    const harnessWithChallenge = await createKernelTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a - b\n',
        'test/calc.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      plugins: [
        adaptLegacyExtension(
          createSpecCriticExtension({
            criticProvider: criticWithChallenge,
            maxSteps: 10,
            budgetMs: 60_000
          })
        )
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        fauxResponse('Finished.')
      ]
    })

    const capturedWithoutChallenge: string[] = []
    const criticWithoutChallenge = createFauxChatProvider({
      responses: [
        (input) => {
          const userText =
            input.messages[1]?.parts[0]?.type === 'text' ? input.messages[1].parts[0].text : ''
          capturedWithoutChallenge.push(userText)
          return fauxResponse('{"verdict":"PASS","gaps":[]}')
        }
      ]
    })

    const harnessWithoutChallenge = await createKernelTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a - b\n',
        'test/calc.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      plugins: [
        adaptLegacyExtension(
          createSpecCriticExtension({
            criticProvider: criticWithoutChallenge,
            challengeOmissions: false,
            maxSteps: 10,
            budgetMs: 60_000
          })
        )
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        fauxResponse('Finished.')
      ]
    })

    try {
      await harnessWithChallenge.prompt(taskPrompt)
      expect(capturedWithChallenge).toHaveLength(1)
      expect(capturedWithChallenge[0]).toContain('consensus challenger')
      expect(capturedWithChallenge[0]).toContain('Omission Challenge Checklist')
      expect(capturedWithChallenge[0]).toContain(
        '1. Return the arithmetic sum for positive and negative integers.'
      )
      expect(capturedWithChallenge[0]).toContain(
        '2. Throw TypeError when either argument is not a finite number.'
      )
      expect(capturedWithChallenge[0]).toContain('3. Preserve deterministic zero sign for -0 + 0.')
      expect(capturedWithChallenge[0]).not.toContain('4. Fenced example line must not be extracted')

      await harnessWithoutChallenge.prompt(taskPrompt)
      expect(capturedWithoutChallenge).toHaveLength(1)
      expect(capturedWithoutChallenge[0]).not.toContain('Omission Challenge Checklist')
    } finally {
      await harnessWithChallenge.cleanup()
      await harnessWithoutChallenge.cleanup()
    }
  })

  it('user finishes after a failing verification command when SpecCritic is active, then critic stays silent and never overrides test failure', async () => {
    const criticProvider = createFauxChatProvider({
      responses: [fauxResponse('{"verdict":"PASS","gaps":[]}')]
    })

    const testHarness = await createKernelTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a - b\n',
        'test/pass.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n',
        'test/fail.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("fails", () => assert.equal(1, 2))\n'
      },
      plugins: [
        adaptLegacyExtension(
          createSpecCriticExtension({
            criticProvider,
            maxSteps: 10,
            budgetMs: 60_000
          })
        )
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/pass.test.mjs' }, 'b1')]),
        // Subsequent failing verification command invalidates prior passing state.
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/fail.test.mjs' }, 'b2')]),
        fauxResponse('Stopping with failing test.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add and ensure all tests pass.')
      expect(result.text).toBe('Stopping with failing test.')
      expect(criticProvider.getState().requests).toHaveLength(0)
    } finally {
      await testHarness.cleanup()
    }
  })
})
