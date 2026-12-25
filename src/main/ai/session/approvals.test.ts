import { afterEach, describe, expect, it } from 'vitest'

import type { ToolPermissionData } from '@mico/coding-agent/contracts'
import { ToolApprovals } from './approvals'
import { DurableApprovalStore } from './durable-approvals'
import { openSessionDatabase, removeTemporaryPaths } from './test-helpers'

const request = {
  ownerId: 'owner-1',
  sessionId: 'session-1',
  requestId: 'turn-1',
  toolCallId: 'tool-1',
  toolName: 'Bash',
  input: { command: 'echo hello' },
  cwd: '/workspace',
  reason: 'Review this command.'
}

describe('permission requests', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })
  it('user answers from another window when approval is pending, then the operation remains suspended', async () => {
    const requests = new ToolApprovals()
    const events: ToolPermissionData[] = []
    const result = requests.request(request, new AbortController().signal, (event) =>
      events.push(event)
    )
    expect(() =>
      requests.respond('owner-2', { approvalId: events[0].approvalId, decision: 'allow' })
    ).toThrow('not pending')
    requests.respond('owner-1', { approvalId: events[0].approvalId, decision: 'deny' })
    expect(await result).toBe(false)
    expect(events.map(({ state }) => state)).toEqual(['pending', 'denied'])
  })

  it('user answers twice when approval has settled, then the second decision is rejected', async () => {
    const requests = new ToolApprovals()
    const events: ToolPermissionData[] = []
    const result = requests.request(request, new AbortController().signal, (event) =>
      events.push(event)
    )
    const response = { approvalId: events[0].approvalId, decision: 'allow' as const }
    requests.respond('owner-1', response)
    expect(await result).toBe(true)
    expect(() => requests.respond('owner-1', response)).toThrow('not pending')
  })

  it('user stops a turn when approval is pending, then old approval cannot execute it', async () => {
    const requests = new ToolApprovals()
    const controller = new AbortController()
    const events: ToolPermissionData[] = []
    const result = requests.request(request, controller.signal, (event) => events.push(event))
    controller.abort(new Error('Turn cancelled'))
    await expect(result).rejects.toThrow('Turn cancelled')
    expect(events.map(({ state }) => state)).toEqual(['pending', 'cancelled'])
    expect(() =>
      requests.respond('owner-1', { approvalId: events[0].approvalId, decision: 'allow' })
    ).toThrow('not pending')
  })

  it('user starts an approval when the turn signal is already aborted, then it rejects without prompting', () => {
    const requests = new ToolApprovals()
    const controller = new AbortController()
    controller.abort(new Error('Already aborted'))
    const events: ToolPermissionData[] = []

    expect(() =>
      requests.request(request, controller.signal, (event) => events.push(event))
    ).toThrow('Already aborted')
    expect(events).toEqual([])
  })

  it('user loses the approval channel when prompting or settling, then pending state clears and execution rejects', async () => {
    const requests = new ToolApprovals()
    let pendingId = ''

    const failedPrompt = requests.request(request, new AbortController().signal, (event) => {
      pendingId = event.approvalId
      throw new Error('Channel closed')
    })
    await expect(failedPrompt).rejects.toThrow(
      'Could not request tool approval. The operation was not executed.'
    )
    expect(() => requests.respond('owner-1', { approvalId: pendingId, decision: 'allow' })).toThrow(
      'not pending'
    )

    const delivered: ToolPermissionData[] = []
    const failedSettlement = requests.request(request, new AbortController().signal, (event) => {
      delivered.push(event)
      if (event.state !== 'pending') throw new Error('Renderer gone')
    })
    requests.respond('owner-1', { approvalId: delivered[0].approvalId, decision: 'allow' })
    await expect(failedSettlement).rejects.toThrow(
      'Could not deliver the approval decision. The operation was not executed.'
    )
    expect(() =>
      requests.respond('owner-1', { approvalId: delivered[0].approvalId, decision: 'allow' })
    ).toThrow('not pending')
  })

  it('user settles requestOutcome with session rule, modified input, or feedback when answering, then rich outcomes return accurately', async () => {
    const requests = new ToolApprovals()
    const events: ToolPermissionData[] = []

    const sessionRulePending = requests.requestOutcome(
      { ...request, input: { command: 'pnpm test src/app.test.ts' } },
      new AbortController().signal,
      (event) => events.push(event)
    )
    expect(events[0]?.suggestedSessionRule).toEqual({
      scope: 'bash_prefix',
      value: 'pnpm test',
      label: 'Allow "pnpm test" commands in this workspace'
    })
    expect(events[0]?.allowEditInput).toBe(true)
    requests.respond('owner-1', {
      approvalId: events[0].approvalId,
      decision: 'allow_session_rule',
      sessionRule: { scope: 'bash_prefix', value: 'pnpm test' }
    })
    expect(await sessionRulePending).toEqual({
      approved: true,
      sessionRule: { scope: 'bash_prefix', value: 'pnpm test' }
    })

    const modifyEvents: ToolPermissionData[] = []
    const modifyPending = requests.requestOutcome(request, new AbortController().signal, (event) =>
      modifyEvents.push(event)
    )
    requests.respond('owner-1', {
      approvalId: modifyEvents[0].approvalId,
      decision: 'modify_and_allow',
      modifiedInput: { command: 'echo edited' }
    })
    expect(await modifyPending).toEqual({
      approved: true,
      modifiedInput: { command: 'echo edited' }
    })

    const denyEvents: ToolPermissionData[] = []
    const denyPending = requests.requestOutcome(request, new AbortController().signal, (event) =>
      denyEvents.push(event)
    )
    requests.respond('owner-1', {
      approvalId: denyEvents[0].approvalId,
      decision: 'deny',
      feedback: 'Run lint instead.'
    })
    expect(await denyPending).toEqual({
      approved: false,
      feedback: 'Run lint instead.'
    })
  })

  it('user requests approval for a dangerous command when prompting, then suggestedSessionRule is omitted and session rules are blocked', async () => {
    const requests = new ToolApprovals()
    const events: ToolPermissionData[] = []

    const pending = requests.requestOutcome(
      {
        ...request,
        input: { command: 'rm -rf .git' },
        intent: 'dangerous',
        suggestedSessionRule: {
          scope: 'bash_prefix',
          value: 'rm -rf',
          label: 'Should be stripped'
        }
      },
      new AbortController().signal,
      (event) => events.push(event)
    )

    expect(events[0]?.intent).toBe('dangerous')
    expect(events[0]?.suggestedSessionRule).toBeUndefined()
    expect(() =>
      requests.respond('owner-1', {
        approvalId: events[0].approvalId,
        decision: 'allow_session_rule',
        sessionRule: { scope: 'bash_prefix', value: 'rm' }
      })
    ).toThrow('dangerous')

    requests.respond('owner-1', { approvalId: events[0].approvalId, decision: 'deny' })
    expect(await pending).toEqual({ approved: false })
  })

  it('user requests approval for protected or ordinary writes when deriving rules, then protected paths align with path policy', async () => {
    const requests = new ToolApprovals()
    const protectedPaths = [
      'DESIGN.md',
      'packages/ui/DESIGN.md',
      'DESIGN.md:$DATA',
      '.zshrc',
      '.zshenv',
      '.bashrc',
      '.profile',
      'config.fish',
      '.cargo/config.toml',
      'skills/demo/SKILL.md',
      '.agents/skills/demo/SKILL.md',
      'AGENTS.md',
      '.git/config',
      '.env.local',
      'package.json'
    ]

    for (const filePath of protectedPaths) {
      const events: ToolPermissionData[] = []
      const pending = requests.requestOutcome(
        {
          ...request,
          toolCallId: `write-${filePath}`,
          toolName: 'Write',
          input: { file_path: filePath, content: 'updated' }
        },
        new AbortController().signal,
        (event) => events.push(event)
      )
      expect(events[0]?.suggestedSessionRule).toBeUndefined()
      requests.respond('owner-1', { approvalId: events[0].approvalId, decision: 'deny' })
      await pending
    }

    const ordinaryEvents: ToolPermissionData[] = []
    const ordinaryPending = requests.requestOutcome(
      {
        ...request,
        toolCallId: 'write-src',
        toolName: 'Write',
        input: { file_path: 'src/app.ts', content: 'export const ok = true' }
      },
      new AbortController().signal,
      (event) => ordinaryEvents.push(event)
    )
    expect(ordinaryEvents[0]?.suggestedSessionRule).toEqual({
      scope: 'file_dir',
      value: 'src',
      label: 'Allow file edits in src/'
    })
    requests.respond('owner-1', { approvalId: ordinaryEvents[0].approvalId, decision: 'deny' })
    await ordinaryPending
  })

  it('user responds to mirrored approvals when backed by DurableApprovalStore, then approved, denied, cancelled, and expired states sync', async () => {
    const database = await openSessionDatabase()
    database.connection
      .prepare(
        'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, 1, 1, 1)'
      )
      .run('session-1', 'Mirrored Approvals')

    let clock = 10_000
    const durableStore = new DurableApprovalStore({
      database,
      now: () => clock,
      defaultTtlMs: 1_000
    })
    const requests = new ToolApprovals({ durableStore })

    // 1. Approved approval mirrors pending -> approved.
    const allowEvents: ToolPermissionData[] = []
    const allowPending = requests.requestOutcome(
      { ...request, toolCallId: 'call-allow' },
      new AbortController().signal,
      (event) => allowEvents.push(event)
    )
    expect(durableStore.get(allowEvents[0].approvalId)?.status).toBe('pending')
    requests.respond('owner-1', { approvalId: allowEvents[0].approvalId, decision: 'allow' })
    expect(await allowPending).toEqual({ approved: true })
    expect(durableStore.get(allowEvents[0].approvalId)?.status).toBe('approved')

    // 2. Denied approval mirrors pending -> rejected.
    const denyEvents: ToolPermissionData[] = []
    const denyPending = requests.requestOutcome(
      { ...request, toolCallId: 'call-deny' },
      new AbortController().signal,
      (event) => denyEvents.push(event)
    )
    requests.respond('owner-1', {
      approvalId: denyEvents[0].approvalId,
      decision: 'deny',
      feedback: 'No thanks'
    })
    expect(await denyPending).toEqual({ approved: false, feedback: 'No thanks' })
    expect(durableStore.get(denyEvents[0].approvalId)?.status).toBe('rejected')

    // 3. Aborted approval mirrors pending -> cancelled.
    const cancelController = new AbortController()
    const cancelEvents: ToolPermissionData[] = []
    const cancelPending = requests.requestOutcome(
      { ...request, toolCallId: 'call-cancel' },
      cancelController.signal,
      (event) => cancelEvents.push(event)
    )
    cancelController.abort(new Error('Aborted by user'))
    await expect(cancelPending).rejects.toThrow('Aborted by user')
    expect(durableStore.get(cancelEvents[0].approvalId)?.status).toBe('cancelled')

    // 4. Settlement emit failure transitions approved -> cancelled fail-closed.
    const emitFailEvents: ToolPermissionData[] = []
    const emitFailPending = requests.requestOutcome(
      { ...request, toolCallId: 'call-emit-fail' },
      new AbortController().signal,
      (event) => {
        emitFailEvents.push(event)
        if (event.state !== 'pending') throw new Error('Renderer disconnected')
      }
    )
    requests.respond('owner-1', { approvalId: emitFailEvents[0].approvalId, decision: 'allow' })
    await expect(emitFailPending).rejects.toThrow('Could not deliver the approval decision')
    expect(durableStore.get(emitFailEvents[0].approvalId)?.status).toBe('cancelled')

    // 5. Expired approval rejects fail-closed even when owner attempts to allow it.
    const expiredEvents: ToolPermissionData[] = []
    const expiredPending = requests.requestOutcome(
      { ...request, toolCallId: 'call-expired' },
      new AbortController().signal,
      (event) => expiredEvents.push(event)
    )
    clock += 2_000
    requests.respond('owner-1', { approvalId: expiredEvents[0].approvalId, decision: 'allow' })
    await expect(expiredPending).rejects.toThrow('expired before it could be decided')
    expect(durableStore.get(expiredEvents[0].approvalId)?.status).toBe('expired')
  })
})
