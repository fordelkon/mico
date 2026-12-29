import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import type { SubagentEventRecord, SubagentRunState } from '@mico/protocol'
import { expect, it } from 'vitest'
import { createTestHarness } from '../testing'

const runId = 'run_review'
const launch = fauxResponse([
  fauxToolCall('SpawnAgent', { background: false, task: 'Review the release notes.' })
])
const wait = fauxResponse([fauxToolCall('WaitAgents', {})])

function ask(message: string) {
  return fauxResponse([fauxToolCall('MessageParent', { message, waitForReply: true })])
}

it('user waits for a sibling when a worker asks twice, then each reply reaches it once', async () => {
  const verifyId = 'run_verify'
  const release = Promise.withResolvers<void>()
  const verifier = createFauxChatProvider({ responses: [fauxResponse('Tests verified.')] })
  const waitForSibling = fauxResponse([fauxToolCall('WaitAgents', { runIds: [verifyId] })])
  let firstQuestionId: string
  const questions: SubagentEventRecord[] = []
  const replies: SubagentEventRecord[] = []
  const states: SubagentRunState[] = []
  const worker = createFauxChatProvider({
    responses: [ask('Which version?'), ask('Which platform?'), fauxResponse('Review verified.')]
  })
  const test = await createTestHarness({
    responses: [
      fauxResponse([
        fauxToolCall('SpawnAgent', {
          background: false,
          agents: [
            { task: 'Review the release notes.' },
            { role: 'verifier', task: 'Check the tests.' }
          ]
        })
      ]),
      waitForSibling,
      (input) => {
        const result = input.messages.findLast((item) => item.role === 'tool')
        firstQuestionId = JSON.parse(result?.parts[0]?.output ?? '{}').messages[0].messageId
        return fauxResponse([
          fauxToolCall('SendAgent', {
            runId,
            message: 'Use version 3.',
            replyTo: firstQuestionId,
            wait: true
          })
        ])
      },
      waitForSibling,
      () =>
        fauxResponse([
          fauxToolCall('SendAgent', { runId, message: 'Stale answer.', replyTo: firstQuestionId })
        ]),
      fauxResponse([fauxToolCall('SendAgent', { runId, message: 'Use Windows.', wait: false })]),
      () => {
        release.resolve()
        return fauxResponse([fauxToolCall('WaitAgents', { runIds: [runId, verifyId] })])
      },
      fauxResponse('Done.')
    ],
    subagents: {
      managedDelegation: true,
      createRunId: (role) => (role === 'verifier' ? verifyId : runId),
      provider: worker,
      resolveProvider: ({ id }) =>
        id === 'verifier'
          ? {
              provider: {
                ...verifier,
                async stream(input) {
                  await release.promise
                  return verifier.stream(input)
                }
              }
            }
          : undefined,
      eventSink: {
        emit(event) {
          if (event.type === 'run_snapshot' && event.run.runId === runId)
            states.push(event.run.state)
          if (event.type !== 'event') return
          if (event.event.kind === 'progress' && event.event.payload?.source === 'MessageParent') {
            questions.push(event.event)
          }
          if (event.event.kind === 'message_sent') replies.push(event.event)
        }
      }
    },
    tools: {
      profile: 'full'
    }
  })
  try {
    const result = await test.prompt('Delegate the release review.')
    expect(result.text).toBe('Done.')
    const firstRequest = test.provider.getState().requests[0]
    const controls = firstRequest.tools?.filter(({ name }) =>
      ['SpawnAgent', 'SendAgent', 'WaitAgents'].includes(name)
    )
    expect(controls).toHaveLength(3)
    expect(JSON.stringify(controls)).toContain('"background"')
    expect(JSON.stringify(controls)).not.toMatch(/"timeoutMs"|"maxSteps"/)
    expect(JSON.stringify(firstRequest.messages)).not.toMatch(/maxSteps/)
    expect(states).toContain('waiting_parent')
    expect(states.at(-1)).toBe('completed')
    expect(questions).toHaveLength(2)
    expect(questions[0].id).not.toBe(questions[1].id)
    expect(
      test
        .getToolTraces()
        .filter((trace) => trace.toolName === 'SendAgent')
        .map((trace) => trace.isError)
    ).toEqual([false, true, false])
    const waits = test.getToolTraces().filter((trace) => trace.toolName === 'WaitAgents')
    expect(waits.slice(0, 2).map((trace) => trace.details)).toMatchObject(
      questions.map(({ id, message }) => ({
        messages: [{ runId, messageId: id, message, waitForReply: true }],
        pending: [{ runId: verifyId }],
        timedOut: false
      }))
    )
    expect(waits.at(-1)?.details).toMatchObject({
      completed: [
        { runId, summary: 'Review verified.' },
        { runId: verifyId, summary: 'Tests verified.' }
      ]
    })
    expect(replies.map((event) => event.payload?.replyTo)).toEqual(questions.map(({ id }) => id))
    const { requests } = worker.getState()
    expect(requests).toHaveLength(3)
    const answers = requests.map(({ messages }) =>
      messages.flatMap((item) =>
        item.role === 'user'
          ? item.parts.flatMap((part) =>
              part.type === 'text' &&
              ['Use version 3.', 'Use Windows.', 'Stale answer.'].includes(part.text)
                ? [part.text]
                : []
            )
          : []
      )
    )
    expect(answers).toEqual([[], ['Use version 3.'], ['Use version 3.', 'Use Windows.']])
  } finally {
    release.resolve()
    await test.cleanup()
  }
})

it('user requests a review when a question stays unanswered, then the report is partial', async () => {
  const states: SubagentRunState[] = []
  const worker = createFauxChatProvider({
    responses: [ask('Which version?'), fauxResponse('Version unresolved.')]
  })
  const test = await createTestHarness({
    responses: [
      launch,
      wait,
      fauxResponse('Review pending.'),
      fauxResponse('Version still needed.')
    ],
    subagents: {
      managedDelegation: true,
      createRunId: () => runId,
      provider: worker,
      eventSink: {
        emit(event) {
          if (event.type === 'run_snapshot') states.push(event.run.state)
        }
      }
    },
    tools: {
      profile: 'full'
    }
  })
  try {
    const result = await test.prompt('Delegate the release review.')
    expect(states).toContain('waiting_parent')
    expect(states.at(-1)).toBe('partial_budget')
    expect(
      test.getToolTraces().find((trace) => trace.toolName === 'WaitAgents')?.details
    ).toMatchObject({
      messages: [{ runId, waitForReply: true, message: 'Which version?' }]
    })
    expect(worker.getState().requests.at(-1)?.toolChoice).toBe('none')
    expect(JSON.stringify(test.provider.getState().requests.at(-1)?.messages)).toContain(
      'Version unresolved.'
    )
    expect(result.text).toBe('Version still needed.')
  } finally {
    await test.cleanup()
  }
})

it('user cancels when a worker awaits an answer, then the blocked worker stops', async () => {
  const waiting = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<SubagentRunState>()
  const worker = createFauxChatProvider({ responses: [ask('Which version?')] })
  const test = await createTestHarness({
    responses: [launch, wait, fauxResponse('Review pending.')],
    subagents: {
      managedDelegation: true,
      createRunId: () => runId,
      provider: worker,
      eventSink: {
        emit(event) {
          if (event.type !== 'run_snapshot') return
          if (event.run.state === 'waiting_parent') waiting.resolve()
          if (event.run.finishedAt !== undefined) finished.resolve(event.run.state)
        }
      }
    },
    tools: {
      profile: 'full'
    }
  })
  try {
    const turn = test.prompt('Delegate the release review.')
    await Promise.race([waiting.promise, turn])
    await test.session.abort()
    expect((await turn).aborted).toBe(true)
    expect(await finished.promise).toBe('aborted')
    expect(worker.getState().requests).toHaveLength(1)
  } finally {
    await test.cleanup()
  }
})
