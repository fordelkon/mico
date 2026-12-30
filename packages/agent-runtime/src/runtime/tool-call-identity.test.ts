import {
  createFauxChatProvider,
  fauxInvalidToolCall,
  fauxResponse,
  fauxToolCall
} from '@mico/ai-providers/testing'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createAgentSession } from '../presets'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tests/tools/test-helpers'

afterEach(removeTemporaryPaths)

it('user reopens a session when a model reused one ID, then reads, invalid calls and denied writes replay in order', async () => {
  const cwd = await createTemporaryWorkspace('mico-call-identity-')
  const sessionFile = join(cwd, 'session.jsonl')
  await writeFile(join(cwd, 'note.txt'), 'original')
  const approvals: string[] = []
  const provider = createFauxChatProvider({
    responses: [
      fauxResponse([
        fauxToolCall('Read', { file_path: 'note.txt' }, 'd'),
        fauxInvalidToolCall('Read', '{', 'Invalid JSON.', 'd'),
        fauxToolCall('Write', { file_path: 'note.txt', content: 'new' }, 'd'),
        fauxToolCall('Write', { file_path: 'other.txt', content: 'other' }, 'd')
      ]),
      fauxResponse('Both writes were denied.')
    ]
  })
  const session = await createAgentSession({
    provider,
    cwd,
    storage: {
      sessionFile
    },
    policy: {
      approval: async (request) => {
        approvals.push(request.toolCallId)
        return false
      }
    }
  })
  try {
    const { steps, toolTraces } = await session.prompt('Read the note and ask before writing.')
    const results = steps[0].toolResults
    const ids = results.map((result) => result.toolCallId)
    expect(ids[0]).toBe('d')
    expect(new Set(ids).size).toBe(4)
    expect(approvals).toEqual(ids.slice(2))
    expect(toolTraces.map((trace) => trace.toolCallId).sort()).toEqual([...ids].sort())
    expect(results.map((result) => result.isError)).toEqual([false, true, true, true])
    expect(results[0].output).toContain('original')
    expect(results[1].output).toContain('Invalid JSON.')
    expect(await readFile(join(cwd, 'note.txt'), 'utf8')).toBe('original')
  } finally {
    await session.dispose()
  }
  const reloaded = await createAgentSession({
    provider,
    cwd,
    storage: {
      sessionFile
    }
  })
  try {
    const replayed = reloaded.history.messages().find((message) => message.role === 'tool')
    const sent = provider.getState().requests[1].messages.find((message) => message.role === 'tool')
    expect(replayed?.parts).toHaveLength(4)
    expect(replayed?.parts).toEqual(sent?.parts)
  } finally {
    await reloaded.dispose()
  }
})
