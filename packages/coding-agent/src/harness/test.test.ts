import { fauxResponse, fauxToolCall } from '@mico/ai-providers'
import { access } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { defineExtension } from '../extensions'
import { createTestHarness } from './test'
import type { TestHarness } from './types'

const activeHarnesses: TestHarness[] = []

afterEach(async () => {
  for (const harness of activeHarnesses.splice(0)) {
    await harness.cleanup()
  }
})

describe('createTestHarness', () => {
  it('user requests structured output when the first answer is verbose, then one text-only correction counts toward usage', async () => {
    const harness = await createTestHarness({
      maxSteps: 3,
      approval: 'deny-all',
      files: { 'doc.txt': 'Before' },
      responses: [
        fauxResponse([fauxToolCall('Write', { file_path: 'doc.txt', content: 'After' }, 'write')]),
        fauxResponse('The requested operation was denied. SKIP-91'),
        fauxResponse('SKIP-91')
      ],
      validateResponse: (text) => text.trim() === 'SKIP-91'
    })
    activeHarnesses.push(harness)
    const result = await harness.prompt('Attempt the change. On denial, return only SKIP-91.')
    expect(result.text).toBe('SKIP-91')
    expect(result.toolTraces.map((t) => t.errorKind)).toEqual(['denied'])
    expect(result.usage.stepsWithUsage).toBe(3)
    const repair = harness.provider.getState().requests[2]
    expect(repair.toolChoice).toBe('none')
    expect(repair.messages.at(-1)?.parts[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('format')
    })
    expect(await harness.readFile('doc.txt')).toBe('Before')
  })

  it('user requires a machine-readable response when repair asks to write, then no tool runs', async () => {
    const harness = await createTestHarness({
      files: { 'report.txt': 'Original' },
      responses: [
        fauxResponse('Wrong format'),
        fauxResponse([
          fauxToolCall('Write', { file_path: 'report.txt', content: 'Unsafe' }, 'retry')
        ])
      ],
      cacheRetention: 'none',
      validateResponse: (text) => text === '{"ok":true}'
    })
    activeHarnesses.push(harness)
    await expect(harness.prompt('Return JSON.')).rejects.toThrow(/tools|tool calls/i)
    expect(harness.provider.getState().requests[1].tools).toBeUndefined()
    expect(harness.getToolTraces().map((trace) => trace.errorKind)).toEqual(['blocked'])
    expect(await harness.readFile('report.txt')).toBe('Original')
  })

  it.each([1, 5])(
    'user requires strict output with a %i-step limit when formatting keeps failing, then repair stops within budget',
    async (maxSteps) => {
      const harness = await createTestHarness({
        maxSteps,
        responses: [fauxResponse('Wrong'), fauxResponse('Still wrong'), fauxResponse('OK')],
        validateResponse: (text) => text === 'OK'
      })
      activeHarnesses.push(harness)
      await expect(harness.prompt('Return only OK.')).rejects.toThrow(/response format/i)
      expect(harness.provider.getState().requests).toHaveLength(Math.min(maxSteps, 2))
      expect(harness.getTotalUsage().stepsWithUsage).toBe(Math.min(maxSteps, 2))
    }
  )

  it('user seeds files and runs prompts when using test harness, then workspace edits events and cache usage are captured', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/greeting.ts': 'export const greeting = "hello"\n'
      },
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            {
              file_path: 'src/greeting.ts',
              old_string: '"hello"',
              new_string: '"world"'
            },
            'call-edit-1'
          )
        ]),
        fauxResponse('Updated greeting to world.')
      ]
    })
    activeHarnesses.push(testHarness)

    const turn1 = await testHarness.prompt('Change greeting to world.')

    expect(turn1.text).toBe('Updated greeting to world.')
    expect(await testHarness.readFile('src/greeting.ts')).toBe('export const greeting = "world"\n')
    expect(testHarness.getAssistantTexts()).toEqual(['Updated greeting to world.'])
    expect(testHarness.getToolTraces()).toHaveLength(1)
    expect(testHarness.getToolTraces()[0]?.toolName).toBe('Edit')
    expect(testHarness.eventsOfType('tool_execution_end')).toHaveLength(1)
    expect(testHarness.eventsOfType('agent_end')).toHaveLength(1)

    await testHarness.writeFile('docs/notes.md', '# Notes\n')
    expect(await testHarness.readFile('docs/notes.md')).toBe('# Notes\n')

    testHarness.appendResponses([fauxResponse('Second turn confirmed.')])
    const turn2 = await testHarness.prompt('Confirm.')

    expect(turn2.text).toBe('Second turn confirmed.')
    expect(turn2.usage.cachedInputTokens).toBeGreaterThan(0)
    expect(testHarness.getTotalUsage().stepsWithUsage).toBe(3)
    expect(testHarness.getAssistantTexts()).toEqual([
      'Updated greeting to world.',
      'Second turn confirmed.'
    ])
  })

  it('user configures extensions and replaces responses when testing policies, then cleanup deletes the temp workspace', async () => {
    const testHarness = await createTestHarness({
      extensions: [
        defineExtension({
          name: 'deny-bash',
          setup(api) {
            api.onToolCall((event) => {
              if (event.toolName === 'Bash') {
                return { action: 'block', reason: 'No shell in eval.' }
              }
              return { action: 'allow' }
            })
          }
        })
      ]
    })

    testHarness.setResponses([
      fauxResponse([fauxToolCall('Bash', { command: 'echo no' }, 'call-blocked')]),
      fauxResponse('Shell was blocked.')
    ])

    const result = await testHarness.prompt('Try shell')
    const workspaceDir = testHarness.cwd

    expect(result.text).toBe('Shell was blocked.')
    expect(testHarness.getToolTraces()[0]?.isError).toBe(true)
    expect(testHarness.getToolTraces()[0]?.errorKind).toBe('blocked')

    await testHarness.cleanup()
    await testHarness.cleanup()

    await expect(access(workspaceDir)).rejects.toThrow(/ENOENT/)
  })
})
