import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { createSession } from '@mico/coding-agent'
import { createGovernancePlugin } from '@mico/plugin-governance'
import type { ToolPermissionData } from '@mico/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSessionStore,
  createTemporaryWorkspace,
  removeTemporaryPaths,
  TEST_PROFILE
} from './__tests__/test-helpers'
import { ToolApprovals } from './approvals'
import { createDesktopPolicyGate, createSqliteKernelSessionStore } from './kernel-adapter'

afterEach(removeTemporaryPaths)

describe('Desktop SQLite + ToolApprovals kernel adapter', () => {
  it('user runs a kernel session backed by SqliteSessionStore when a write is approved, then SQLite persists the turn and journal', async () => {
    const cwd = await createTemporaryWorkspace('mico-kernel-adapter-')
    await writeFile(join(cwd, 'notes.txt'), 'secret=ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n')
    const { runtime } = await createSessionStore()
    const created = runtime.createSession({
      title: 'Kernel SQLite Session',
      projectId: 'proj-1',
      cwd,
      defaultProfile: TEST_PROFILE
    })
    const approvals = new ToolApprovals()
    const requestedApprovals: ToolPermissionData[] = []

    const store = createSqliteKernelSessionStore({
      store: runtime,
      sessionId: created.id,
      profile: TEST_PROFILE
    })
    const policy = createDesktopPolicyGate({
      approvals,
      ownerId: 'window-1',
      requestId: () => 'req-1',
      emitPermission: (data) => {
        if (data.state === 'pending') {
          requestedApprovals.push(data)
          queueMicrotask(() => {
            approvals.respond('window-1', { approvalId: data.approvalId, decision: 'allow' })
          })
        }
      }
    })

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Read', { file_path: 'notes.txt' }, 'read-1'),
          fauxToolCall('Write', { file_path: 'out.txt', content: 'persisted' }, 'write-1')
        ]),
        fauxResponse('Saved out.txt safely.')
      ]
    })

    const session = await createSession({
      provider,
      cwd,
      store,
      policy,
      plugins: [createGovernancePlugin()]
    })
    try {
      const result = await session.prompt('Read notes.txt and write out.txt')
      expect(result.text).toBe('Saved out.txt safely.')
      expect(requestedApprovals).toHaveLength(1)
      expect(requestedApprovals[0]?.toolName).toBe('Write')
      // Secret redaction from GovernancePlugin still runs cleanly on the desktop store.
      expect(result.toolTraces[0]?.output).not.toContain('ghp_AAAA')

      const persisted = runtime.loadSession(created.id)
      expect(persisted.messages).toHaveLength(2)
      expect(persisted.messages[1]?.role).toBe('assistant')
      expect(runtime.hasUnsettledToolOutcomes(created.id)).toBe(false)
    } finally {
      await session.dispose()
    }
  })

  it('user runs an unattended desktop kernel session when a write is attempted, then DesktopPolicyGate fails closed', async () => {
    const cwd = await createTemporaryWorkspace('mico-kernel-adapter-')
    const { runtime } = await createSessionStore()
    const created = runtime.createSession({
      title: 'Scheduled Kernel Session',
      projectId: 'proj-1',
      cwd,
      defaultProfile: TEST_PROFILE
    })
    const approvals = new ToolApprovals()
    const store = createSqliteKernelSessionStore({
      store: runtime,
      sessionId: created.id,
      profile: TEST_PROFILE
    })
    const policy = createDesktopPolicyGate({
      approvals,
      ownerId: 'scheduler',
      requestId: () => 'req-sched',
      emitPermission: () => {
        throw new Error('Scheduled runs must never prompt for interactive approval.')
      }
    })
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Write', { file_path: 'blocked.txt', content: 'no' }, 'w-1')]),
        fauxResponse('Write denied as expected.')
      ]
    })

    const session = await createSession({ provider, cwd, store, policy })
    try {
      const result = await session.prompt('Write blocked.txt')
      expect(result.toolTraces[0]?.isError).toBe(true)
      expect(result.toolTraces[0]?.errorKind).toBe('denied')
    } finally {
      await session.dispose()
    }
  })
})
