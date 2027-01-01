import type { ChatProvider, ChatProviderStreamInput } from '@mico/ai-providers'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import type { JsonObject } from '@mico/protocol'
import { expect, it } from 'vitest'
import { InMemorySubagentRunStore } from '../agents/orchestration/state/in-memory-run-store'
import { createAgentSession } from '../create-agent-session'
import { createTestHarness } from '../testing'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'

const runId = 'run_review'
const review = { managedDelegation: true, coordination: true, createRunId: () => runId }
const launch = call('SpawnAgent', { task: 'Review the release notes.' })
const wait = call('WaitAgents', { runIds: [runId] })
const read = call('Read', { file_path: 'notes.txt' })

function call(toolName: string, input: JsonObject) {
  return fauxResponse([fauxToolCall(toolName, input)])
}

function lastToolResult(input: ChatProviderStreamInput) {
  return input.messages.findLast((item) => item.role === 'tool')?.parts[0]
}

it('user waits when a detached worker shares a note, then the reply can finish before the worker', async () => {
  const publish = Promise.withResolvers<void>()
  const posted = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const store = new InMemorySubagentRunStore()
  const parent = createFauxChatProvider({
    responses: [
      call('SpawnAgent', { task: 'Review notes.', detached: true, background: true }),
      call('WaitAgents', {}),
      fauxResponse('Review continues separately.')
    ]
  })
  const worker = createFauxChatProvider({
    responses: [
      call('MessageParent', { kind: 'note', message: 'Checking release notes.' }),
      fauxResponse('Checked.')
    ]
  })
  const session = await createAgentSession({
    cwd: await createTemporaryWorkspace('mico-detached-note-'),
    tools: { profile: 'full' },
    provider: {
      ...parent,
      async stream(input) {
        // Publish after the parent has prepared its request, before it calls WaitAgents.
        if (parent.getState().callCount === 1) {
          publish.resolve()
          await posted.promise
        }
        return parent.stream(input)
      }
    },
    subagents: {
      ...review,
      store,
      provider: {
        ...worker,
        async stream(input) {
          if (worker.getState().callCount === 0) await publish.promise
          else {
            posted.resolve()
            await finish.promise
          }
          return worker.stream(input)
        }
      }
    }
  })
  const release = () => {
    publish.resolve()
    posted.resolve()
    finish.resolve()
  }
  const safety = AbortSignal.timeout(2_000)
  safety.addEventListener('abort', release, { once: true })
  try {
    const result = await session.prompt('Review the notes in the background.', { signal: safety })
    expect(result.toolTraces[1]).toMatchObject({
      toolName: 'WaitAgents',
      isError: false,
      details: { completed: [], pending: [], timedOut: false }
    })
    expect(store.listEvents(runId)).toContainEqual(
      expect.objectContaining({
        message: 'Checking release notes.',
        payload: expect.objectContaining({ kind: 'note' })
      })
    )
    expect(result.text).toBe('Review continues separately.')
    expect(store.getRun(runId)?.state).toBe('running')
  } finally {
    safety.removeEventListener('abort', release)
    release()
    await session.dispose()
    await removeTemporaryPaths()
  }
})

it('user sees a question when a worker tries to reverse its meaning, then only the original can block', async () => {
  const question = 'Keep legacy support?'
  const reversed = 'Drop legacy support?'
  let questionId = ''
  const worker = createFauxChatProvider({
    responses: [
      call('MessageParent', { kind: 'question', message: question }),
      (input) => {
        questionId = JSON.parse(lastToolResult(input)?.output ?? '{}').messageId
        return call('MessageParent', { kind: 'blocked', message: reversed, replyTo: questionId })
      },
      () => call('MessageParent', { kind: 'blocked', message: question, replyTo: questionId }),
      fauxResponse('Compatibility retained.')
    ]
  })
  const test = await createTestHarness({
    responses: [
      launch,
      wait,
      () =>
        call('SendAgent', {
          runId,
          intent: 'reply',
          replyTo: questionId,
          message: 'Yes.',
          wait: true
        }),
      fauxResponse('Checked.')
    ],
    subagents: { ...review, provider: worker },
    tools: { profile: 'full' }
  })
  try {
    const result = await test.prompt('Review compatibility.', {
      signal: AbortSignal.timeout(2_000)
    })
    expect(result.toolTraces[1].details).toMatchObject({
      messages: [{ kind: 'blocked', message: question, messageId: questionId }]
    })
    expect(JSON.stringify(test.provider.getState().requests)).not.toContain(reversed)
    const { requests } = worker.getState()
    expect(lastToolResult(requests[2])).toMatchObject({ toolName: 'MessageParent', isError: true })
    expect(lastToolResult(requests[3])).toMatchObject({ toolName: 'MessageParent', isError: false })
    expect(result.toolTraces[2].isError).toBe(false)
  } finally {
    await test.cleanup()
  }
})

it('user links two workers when delegating, then only the subscriber receives the finding', async () => {
  const finding = 'The second save drops the revision.'
  const note = 'Checking the revision field.'
  const ready = Promise.withResolvers<void>()
  const published = Promise.withResolvers<void>()
  const store = new InMemorySubagentRunStore()
  let readers = 0
  const source = createFauxChatProvider({
    responses: [
      fauxResponse([
        fauxToolCall('MessageParent', { kind: 'note', message: note }),
        fauxToolCall('MessageParent', {
          kind: 'finding',
          message: finding,
          references: ['save.ts:42']
        })
      ]),
      () => {
        published.resolve()
        return fauxResponse('Source checked.')
      }
    ]
  })
  const subscriber = createFauxChatProvider({
    responses: [read, call('Read', { file_path: 'tests.txt' }), fauxResponse('Tests checked.')]
  })
  const independent = createFauxChatProvider({ responses: [read, fauxResponse('Audit complete.')] })
  // Both readers are already working when the finding arrives.
  const reader = (provider: typeof subscriber): ChatProvider => ({
    ...provider,
    async stream(input) {
      if (!provider.getState().callCount) {
        if (++readers === 2) ready.resolve()
        await published.promise
      }
      return provider.stream(input)
    }
  })
  const test = await createTestHarness({
    files: { 'notes.txt': 'Release notes', 'tests.txt': 'Confirm both saves.' },
    responses: [
      call('SpawnAgent', {
        agents: [
          { key: 'source', task: 'Check the source.' },
          { key: 'tests', role: 'verifier', shareFrom: ['source'], task: 'Check tests.' },
          { key: 'audit', role: 'adversary', task: 'Review independently.' }
        ]
      }),
      fauxResponse('Review complete.')
    ],
    tools: { profile: 'full' },
    subagents: {
      managedDelegation: true,
      coordination: true,
      store,
      createRunId: (role) => `run_${role}`,
      provider: {
        ...source,
        async stream(input) {
          await ready.promise
          return source.stream(input)
        }
      },
      resolveProvider: ({ id }) =>
        id === 'explorer'
          ? undefined
          : { provider: reader(id === 'verifier' ? subscriber : independent) }
    }
  })
  try {
    await test.prompt('Review the change and independently audit the result.')
    expect(test.getToolTraces()[0].details).toMatchObject({
      runs: Array.from({ length: 3 }, () => ({ status: 'settled', state: 'completed' }))
    })
    expect(test.provider.getState().requests).toHaveLength(2)
    const [first, second, report] = subscriber.getState().requests
    expect(JSON.stringify(first.messages)).not.toContain(finding)
    const received = JSON.stringify(second.messages)
    expect(received.split(finding)).toHaveLength(2)
    expect(received).toContain('save.ts:42')
    expect(received).not.toContain(note)
    // A tool call between delivery and synthesis must not erase a peer's evidence.
    expect(JSON.stringify(report.messages).split(finding)).toHaveLength(2)
    expect(report.messages.slice(0, second.messages.length)).toEqual(second.messages)
    expect(report.messages.at(-1)?.role).toBe('tool')
    expect(independent.getState().requests).toHaveLength(2)
    expect(JSON.stringify(independent.getState().requests)).not.toContain(finding)
    const events = store.listEvents('run_verifier')
    const deliveries = events.filter(
      ({ payload }) => payload?.source === 'AgentCoordination' && payload.status === 'queued'
    )
    expect(deliveries).toMatchObject([
      {
        payload: { fromRunId: 'run_explorer', fromKey: 'source', messageId: expect.any(String) }
      }
    ])
    expect(events.filter(({ payload }) => payload?.status === 'included')).toHaveLength(1)
    expect(events).toContainEqual(
      expect.objectContaining({
        runId: 'run_verifier',
        payload: expect.objectContaining({
          status: 'included',
          messageIds: [deliveries[0].payload?.messageId]
        })
      })
    )
  } finally {
    ready.resolve()
    published.resolve()
    await test.cleanup()
  }
})

it('user changes scope when an open question blocks, then only the matching answer releases work', async () => {
  const escalate = Promise.withResolvers<void>()
  const question = 'Keep legacy support?'
  const correction = 'Check Windows only.'
  const answers = ['Yes, preserve compatibility.', 'No, drop legacy support.']
  let questionId = ''
  const worker = createFauxChatProvider({
    responses: [
      call('MessageParent', { kind: 'question', message: question }),
      (input) => {
        questionId = JSON.parse(lastToolResult(input)?.output ?? '{}').messageId
        return call('MessageParent', { kind: 'blocked', message: question, replyTo: questionId })
      },
      fauxResponse('Windows checked.')
    ]
  })
  const test = await createTestHarness({
    responses: [
      launch,
      wait,
      call('SendAgent', { runId, intent: 'steer', message: correction }),
      () =>
        fauxResponse(
          answers.map((message) =>
            fauxToolCall('SendAgent', {
              runId,
              intent: 'reply',
              replyTo: questionId,
              message,
              wait: true
            })
          )
        ),
      fauxResponse('Review complete.')
    ],
    subagents: {
      ...review,
      provider: {
        ...worker,
        async stream(input) {
          if (worker.getState().callCount === 1 && !lastToolResult(input)?.isError)
            await escalate.promise
          return worker.stream(input)
        }
      }
    },
    tools: { profile: 'full' }
  })
  const unsubscribe = test.session.subscribe((event) => {
    if (event.type === 'tool_execution_start' && event.call.toolName === 'WaitAgents')
      escalate.resolve()
  })
  try {
    await test.prompt('Review the release notes.')
    expect(JSON.stringify(test.provider.getState().requests[1].messages)).toContain(question)
    expect(
      test.getToolTraces().find((trace) => trace.toolName === 'WaitAgents')?.details
    ).toMatchObject({
      messages: [{ runId, kind: 'blocked', messageId: questionId }]
    })
    const [steer, ...replies] = test
      .getToolTraces()
      .filter((trace) => trace.toolName === 'SendAgent')
    expect(steer.isError).toBe(false)
    expect(replies).toHaveLength(2)
    expect(replies.filter((trace) => !trace.isError)).toHaveLength(1)
    const { requests } = worker.getState()
    expect(requests).toHaveLength(3)
    const resumed = JSON.stringify(requests[2].messages)
    expect(resumed.split(correction)).toHaveLength(2)
    for (const answer of answers) {
      const reply = replies.find(({ input }) => input.message === answer)
      expect(resumed.split(answer)).toHaveLength(reply?.isError ? 1 : 2)
    }
  } finally {
    escalate.resolve()
    unsubscribe()
    await test.cleanup()
  }
})

it('user returns when a decision is pending, then only a current explicit assignment resumes work', async () => {
  const store = new InMemorySubagentRunStore()
  const worker = createFauxChatProvider({
    responses: [
      call('MessageParent', { kind: 'blocked', message: 'Which release?' }),
      fauxResponse('Release not selected.'),
      fauxResponse('Reviewed version 4.')
    ]
  })
  const test = await createTestHarness({
    responses: [launch, wait, fauxResponse('Review pending.'), fauxResponse('Which release?')],
    subagents: { ...review, store, provider: worker },
    tools: { profile: 'full' }
  })
  try {
    const first = await test.prompt('Delegate the release review.')
    const paused = store.getRun(runId)
    expect(paused).toMatchObject({ state: 'needs_decision', assignmentId: expect.any(String) })
    expect(worker.getState().requests.at(-1)?.toolChoice).toBe('none')
    if (!paused?.assignmentId) throw new Error('Missing assignment for the suspended review.')
    const target = { runId, assignmentId: paused.assignmentId }
    expect(first.toolTraces[0].details).toMatchObject(target)
    test.setResponses([
      call('SendAgent', { ...target, intent: 'steer', message: 'Late correction.' }),
      call('SendAgent', { ...target, intent: 'resume', message: 'Use version 4.', wait: true }),
      call('SendAgent', { ...target, intent: 'resume', message: 'Use version 2.', wait: true }),
      fauxResponse('Version 4 checked.')
    ])
    const result = await test.prompt('Check version 4.')
    expect(result.toolTraces.map((trace) => trace.isError)).toEqual([true, false, true])
    const completed = store.getRun(runId)
    expect(completed).toMatchObject({
      state: 'completed',
      summary: 'Reviewed version 4.',
      assignmentId: expect.any(String)
    })
    expect(completed?.assignmentId).not.toBe(paused.assignmentId)
    expect(result.toolTraces[1].details).toMatchObject({
      runId,
      assignmentId: completed?.assignmentId
    })
    expect(worker.getState().requests).toHaveLength(3)
    const final = JSON.stringify(worker.getState().requests[2].messages)
    expect(final).toContain('Use version 4.')
    expect(final).not.toMatch(/Late correction|Use version 2/)
  } finally {
    await test.cleanup()
  }
})

it('user tracks a milestone when a worker reports twice, then only the first reply counts', async () => {
  const waiting = Promise.withResolvers<void>()
  const store = new InMemorySubagentRunStore()
  let followUpId = ''
  const report = () =>
    call('MessageParent', {
      kind: 'finding',
      message: 'Release date confirmed.',
      replyTo: followUpId
    })
  const worker = createFauxChatProvider({
    responses: [read, report, report, fauxResponse('Review complete.')]
  })
  const test = await createTestHarness({
    files: { 'notes.txt': 'Release notes' },
    responses: [
      call('SpawnAgent', { task: 'Review the release notes.', background: true }),
      call('SendAgent', {
        runId,
        intent: 'ask',
        followUp: true,
        message: 'Tell me when you confirm the release date.'
      }),
      wait,
      wait,
      fauxResponse('Release verified.')
    ],
    tools: { profile: 'full' },
    subagents: {
      ...review,
      store,
      provider: {
        ...worker,
        async stream(input) {
          await waiting.promise
          return worker.stream(input)
        }
      }
    }
  })
  const unsubscribe = test.session.subscribe((event) => {
    if (event.type === 'tool_execution_start' && event.call.toolName === 'WaitAgents')
      waiting.resolve()
    if (event.type !== 'tool_execution_end' || event.execution.result.toolName !== 'SendAgent')
      return
    const { result } = event.execution
    if (!result.isError) followUpId = JSON.parse(result.output).messageId
  })
  try {
    await test.prompt('Check the release date and review the notes.')
    expect(followUpId).toMatch(/\S/)
    const waits = test.getToolTraces().filter((trace) => trace.toolName === 'WaitAgents')
    expect(waits[0].details).toMatchObject({
      messages: [{ replyTo: followUpId, kind: 'finding', message: 'Release date confirmed.' }]
    })
    expect(waits[1].output).not.toContain(followUpId)
    const { requests } = worker.getState()
    expect(JSON.stringify(requests[1].messages)).toContain(followUpId)
    expect(lastToolResult(requests[2])).toMatchObject({ toolName: 'MessageParent', isError: false })
    expect(lastToolResult(requests[3])).toMatchObject({ toolName: 'MessageParent', isError: true })
    expect(
      store
        .listEvents(runId)
        .filter(
          ({ payload }) => payload?.source === 'MessageParent' && payload.replyTo === followUpId
        )
    ).toHaveLength(1)
    expect(store.getRun(runId)).toMatchObject({ state: 'completed', summary: 'Review complete.' })
  } finally {
    waiting.resolve()
    unsubscribe()
    await test.cleanup()
  }
})
