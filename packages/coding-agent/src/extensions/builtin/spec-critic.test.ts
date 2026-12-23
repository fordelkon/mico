import {
  createFauxChatProvider,
  fauxResponse,
  fauxToolCall,
  type ChatProvider
} from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { createTemporaryWorkspace } from '../../tools/test-helpers'
import { createSpecCriticExtension } from './index'
import { createTestHarness } from '../../harness/test'
import { rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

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
    const testHarness = await createTestHarness({
      files: {
        'src/calc.mjs': `${boilerLines.join('\n')}\nexport const add = (a, b) => a - b\n`,
        'test/calc.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      extensions: [
        createSpecCriticExtension({
          provider: criticProvider,
          maxSteps: 10,
          budgetMs: 60_000
        })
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
      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(1)
      expect(continuations[0].text).toContain('Handle negative inputs')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user calls Edit on escaping symlink when SpecCritic is active, then baseline skips unsafe read and never leaks outside file', async () => {
    const outsideDir = await createTemporaryWorkspace('mico-critic-outside-')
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

    const testHarness = await createTestHarness({
      files: {
        'test/app.test.mjs': "import test from 'node:test'\ntest('ok', () => {})\n"
      },
      extensions: [createSpecCriticExtension({ provider: criticProvider, preferDiff: true })],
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

  it('user aborts a turn while SpecCritic is streaming when cancellation fires, then critic aborts immediately without extension error', async () => {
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
                  if (input.signal.aborted) {
                    criticAborted = true
                    reject(new Error('aborted'))
                    return
                  }
                  input.signal.addEventListener(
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

    const extensionErrors: string[] = []
    const testHarness = await createTestHarness({
      files: {
        'src/app.mjs': 'export const ok = 1\n',
        'test/app.test.mjs': "import test from 'node:test'\ntest('ok', () => {})\n"
      },
      onExtensionError: (event) => extensionErrors.push(`${event.extensionName}:${event.hook}`),
      extensions: [
        createSpecCriticExtension({
          provider: hangingCriticProvider,
          criticTimeoutMs: 25_000
        })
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
      testHarness.harness.abort()
      const turn = await pendingTurn

      expect(turn.aborted).toBe(true)
      expect(criticAborted).toBe(true)
      expect(extensionErrors).toEqual([])
    } finally {
      await testHarness.cleanup()
    }
  })
})
