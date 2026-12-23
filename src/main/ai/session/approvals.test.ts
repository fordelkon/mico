import { describe, expect, it } from 'vitest'

import type { ToolPermissionData } from '@mico/coding-agent/contracts'
import { ToolApprovals } from './approvals'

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
})
