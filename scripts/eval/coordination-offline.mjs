import { solutions } from './harness-offline.mjs'

const finding = 'The upper endpoint is currently inclusive.'
const answer = 'Exclude the upper endpoint.'

// Delay the two readers until the source has published. Each reader then takes
// another step, so a delivery to the wrong recipient is observable.
function scriptedProvider(
  { createFauxChatProvider, fauxResponse, fauxToolCall },
  observed,
  scenario
) {
  const published = Promise.withResolvers()
  const call = (name, input) => fauxResponse([fauxToolCall(name, input)])
  const respond = (input) => {
    const results = input.messages.filter((m) => m.role === 'tool').flatMap((m) => m.parts)
    const last = (name) => results.findLast((part) => part.toolName === name)?.output
    if (input.tools?.some((tool) => tool.name === 'MessageParent')) {
      const text = JSON.stringify(input.messages)
      if (!last('Read')) return call('Read', { file_path: 'src/index.mjs' })
      if (text.includes('SOURCE_PROBE')) {
        if (!last('MessageParent'))
          return call('MessageParent', { kind: 'finding', message: finding })
        published.resolve()
        return fauxResponse('Checked the implementation.')
      }
      if (text.includes('CONTROL_PROBE')) {
        observed.controlSawFinding = text.includes(finding)
        return fauxResponse('Checked empty ranges independently.')
      }
      if (!last('MessageParent')) {
        observed.subscriberSawFinding = text.includes(finding)
        return call('MessageParent', {
          kind: 'blocked',
          message: 'How should the upper endpoint be treated?'
        })
      }
      observed.subscriberSawAnswer = text.includes(answer)
      return fauxResponse('Checked the endpoint policy.')
    }
    if (!last('SpawnAgent')) {
      return call('SpawnAgent', {
        background: true,
        agents: [
          { key: 'source', task: 'SOURCE_PROBE Inspect the endpoint comparison.' },
          { key: 'reader', task: 'READER_PROBE Review the policy.', shareFrom: ['source'] },
          { key: 'control', task: 'CONTROL_PROBE Check empty ranges independently.' }
        ]
      })
    }
    const wait = JSON.parse(last('WaitAgents') ?? '{}')
    const question = wait.messages?.find((item) => item.kind === 'blocked')
    if (question && !last('SendAgent')) {
      return call('SendAgent', {
        runId: question.runId,
        assignmentId: question.assignmentId,
        intent: 'reply',
        replyTo: question.messageId,
        message: answer,
        wait: false
      })
    }
    if (!wait.pending || wait.pending.length) {
      const runIds = JSON.parse(last('SpawnAgent')).runs.map((run) => run.runId)
      return call('WaitAgents', { runIds })
    }
    if (!last('Write')) {
      const file_path = 'src/index.mjs'
      return call('Write', { file_path, content: solutions[scenario.id][file_path] })
    }
    if (!last('Bash')) return call('Bash', { command: scenario.verifyCommand })
    return fauxResponse('Verified the boundary change.')
  }
  const provider = createFauxChatProvider({ responses: Array.from({ length: 32 }, () => respond) })
  return {
    ...provider,
    async stream(input) {
      if (
        input.tools?.some((tool) => tool.name === 'MessageParent') &&
        !JSON.stringify(input.messages).includes('SOURCE_PROBE')
      ) {
        const release = () => published.resolve()
        input.signal?.addEventListener('abort', release, { once: true })
        try {
          if (!input.signal?.aborted) await published.promise
        } finally {
          input.signal?.removeEventListener('abort', release)
        }
      }
      return provider.stream(input)
    }
  }
}

export async function runCoordinationOffline(evaluation, testing) {
  const [scenario] = evaluation.selectEvalScenarios(['auto-local-boundary'])
  const observed = {}
  const trial = await evaluation.runSingleEvalTrial({
    scenario,
    arm: {
      id: 'coordination',
      label: 'Directed finding and parent reply',
      subagents: { enabled: true, managedDelegation: true, coordination: true, allowFork: false }
    },
    repeatIndex: 0,
    executionOrder: 'first',
    provider: scriptedProvider(testing, observed, scenario),
    trialTimeoutMs: 20_000,
    defaultMaxSteps: 12
  })
  const metrics = trial.metrics.coordination
  const checks = {
    taskVerified: trial.passed && trial.metrics.verifiedAfterLastEdit,
    independentControl: observed.controlSawFinding === false,
    directedFinding:
      observed.subscriberSawFinding === true &&
      metrics?.peerFindingsQueued === 1 &&
      metrics.peerFindingsIncluded === 1,
    answeredQuestion:
      observed.subscriberSawAnswer === true &&
      metrics?.questions === 1 &&
      metrics.questionsAnswered === 1 &&
      metrics.answersIncluded === 1
  }
  return {
    suite: 'coordination-offline',
    passed: Object.values(checks).every(Boolean),
    checks,
    metrics,
    failureCategory: trial.failureCategory
  }
}
