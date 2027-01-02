import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { createTestWorkspaceRegistry } from './__tests__/workspace-registry-helper'

const commandCleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(commandCleanups.splice(0).map((cleanup) => cleanup()))
  await removeTemporaryPaths()
})

describe('Tool execution journal boundary', () => {
  it('user batches reads when the journal fails, then queued calls stay undispatched', async () => {
    const cwd = await createTemporaryWorkspace('mico-journal-')
    await writeFile(join(cwd, 'a'), 'contents')
    const started: string[] = []
    const settled: string[] = []
    const batch = createTestWorkspaceRegistry(cwd).executeBatch({
      calls: Array.from({ length: 12 }, (_, index) => ({
        toolCallId: String(index),
        toolName: 'Read',
        input: { file_path: 'a' }
      })),
      signal: new AbortController().signal,
      callbacks: {
        onExecutionStarted(call) {
          started.push(call.toolCallId)
        },
        onExecutionSettled({ result }) {
          settled.push(result.toolCallId)
          if (settled.length === 1) throw new Error('Storage unavailable')
        }
      }
    })
    await expect(batch).rejects.toThrow('Storage unavailable')
    expect(started.sort()).toEqual(['0', '1', '2', '3', '4', '5'])
    expect(settled.sort()).toEqual(started)
  })

  it('user cancels parallel reads when one result arrives, then all started siblings drain', async () => {
    const cwd = await createTemporaryWorkspace('mico-journal-')
    await writeFile(join(cwd, 'a'), 'contents')
    const controller = new AbortController()
    const starts: string[] = []
    const settlements: string[] = []
    const outcome = createTestWorkspaceRegistry(cwd).executeBatch({
      calls: [
        { toolCallId: 'first', toolName: 'Read', input: { file_path: 'a' } },
        { toolCallId: 'second', toolName: 'Read', input: { file_path: 'a' } }
      ],
      signal: controller.signal,
      callbacks: {
        onExecutionStarted: (call) => {
          starts.push(call.toolCallId)
        },
        onExecutionSettled: (execution) => {
          settlements.push(execution.result.toolCallId)
          controller.abort()
        }
      }
    })
    await outcome.catch(() => undefined)
    expect([...starts].sort()).toEqual(['first', 'second'])
    expect([...settlements].sort()).toEqual(['first', 'second'])
  })

  it('user interrupts a started command when output arrives, then its outcome remains unknown', async () => {
    const cwd = await createTemporaryWorkspace('mico-journal-')
    const controller = new AbortController()
    const starts: string[] = []
    const settlements: string[] = []
    const registry = createTestWorkspaceRegistry(cwd, { requestApproval: async () => true })
    const pending = registry.execute(
      {
        toolCallId: 'command',
        toolName: 'Bash',
        input: {
          command: 'node -e "process.stdout.write(\'ready\'); setInterval(() => {}, 1000)"'
        }
      },
      controller.signal,
      () => controller.abort(),
      {
        onExecutionStarted: (call) => {
          starts.push(call.toolCallId)
        },
        onExecutionSettled: (execution) => {
          settlements.push(execution.result.toolCallId)
        }
      }
    )
    const drained = pending.catch(() => undefined)
    const cleanup = async () => {
      controller.abort()
      await drained
    }
    commandCleanups.push(cleanup)
    try {
      await expect(pending).rejects.toThrow(/abort/i)
      expect(starts).toEqual(['command'])
      expect(settlements).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('user cannot write when durable start fails, then no side effect occurs', async () => {
    const cwd = await createTemporaryWorkspace('mico-journal-')
    const registry = createTestWorkspaceRegistry(cwd, { approvalMode: 'auto' })
    await expect(
      registry.execute(
        { toolCallId: 'write', toolName: 'Write', input: { file_path: 'a', content: 'data' } },
        new AbortController().signal,
        undefined,
        {
          onExecutionStarted: () => {
            throw new Error('Storage unavailable')
          }
        }
      )
    ).rejects.toThrow('Storage unavailable')
    expect(existsSync(join(cwd, 'a'))).toBe(false)
  })

  it('user writes a file when a post hook fails, then the write settles successfully once with a warning', async () => {
    const cwd = await createTemporaryWorkspace('mico-journal-')
    // Capture the expected observer warning without logging it to the test runner.
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const observations: boolean[] = []
    const registry = createTestWorkspaceRegistry(cwd, {
      approvalMode: 'auto',
      interceptors: {
        afterToolCall: async () => {
          throw new Error('Hook failed')
        }
      }
    })
    const execution = await registry.execute(
      { toolCallId: 'write', toolName: 'Write', input: { file_path: 'a', content: 'data' } },
      new AbortController().signal,
      undefined,
      {
        onExecutionSettled: (execution) => {
          observations.push(execution.result.isError)
        }
      }
    )
    expect(execution.result.isError).toBe(false)
    expect(observations).toEqual([false])
    expect(await readFile(join(cwd, 'a'), 'utf8')).toBe('data')
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('afterToolCall'))
  })
})
