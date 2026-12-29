import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const constraint = 'Do not modify ledger.txt.'
const previousResponseId = 'before-checkpoint'

// Compare the model-facing fixture evidence, ignoring volatile prompt and transport metadata.
function inspectHistory(messages, stage, expectedTail) {
  const visible = []
  const tools = []
  for (const { role, parts } of messages) {
    for (const part of parts) {
      if (part.type === 'text') {
        for (const marker of part.text.match(/HISTORY_[A-Z_]+/g) ?? []) {
          if (marker === 'HISTORY_SUMMARY') {
            assert.ok(part.text.includes(constraint), `${stage} dropped the pinned constraint`)
          }
          visible.push(`${role}/${marker}`)
        }
      } else if (part.type === 'tool-call' || part.type === 'tool-result') {
        tools.push([role, part.type, part.toolName, part.toolCallId])
        visible.push(part.type)
        if (part.type === 'tool-result') {
          assert.equal(part.isError, false, `${stage} read failed`)
          assert.match(part.output, /balance=7321/, `${stage} lost the read payload`)
        }
      }
    }
  }
  assert.deepEqual(
    tools,
    [
      ['assistant', 'tool-call', 'Read', 'read-ledger'],
      ['tool', 'tool-result', 'Read', 'read-ledger']
    ],
    `${stage} must retain one matching tool call and result`
  )
  assert.deepEqual(
    visible,
    [
      'user/HISTORY_SUMMARY',
      'user/HISTORY_READ',
      'tool-call',
      'tool-result',
      'assistant/HISTORY_READY',
      ...expectedTail
    ],
    `${stage} changed the visible history`
  )
  return {
    toolResults: tools.filter(([, type]) => type === 'tool-result').length,
    userTurns: visible.filter(
      (marker) => marker.startsWith('user/') && marker !== 'user/HISTORY_SUMMARY'
    ).length
  }
}

export async function runContextHistory(
  { createAgentSession },
  { createFauxChatProvider, fauxResponse, fauxToolCall }
) {
  const cwd = await mkdtemp(join(tmpdir(), 'mico-eval-history-'))
  try {
    await writeFile(join(cwd, 'ledger.txt'), 'balance=7321\n')
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('HISTORY_ARCHIVED'),
        fauxResponse([fauxToolCall('Read', { file_path: 'ledger.txt' }, 'read-ledger')]),
        fauxResponse('HISTORY_READY', {
          continuation: { provider: 'openai-responses', responseId: previousResponseId }
        }),
        fauxResponse('HISTORY_SUMMARY'),
        fauxResponse('HISTORY_MAIN'),
        fauxResponse('HISTORY_RESUMED'),
        fauxResponse('HISTORY_BRANCHED')
      ]
    })
    const options = {
      provider,
      cwd,
      tools: { profile: 'read-only' },
      storage: { sessionFile: join(cwd, 'session.jsonl') },
      context: { userHome: cwd, runtimeMeter: false }
    }
    async function inspectTurn(session, stage, prompt, previous = []) {
      const start = provider.getState().callCount
      const turn = await session.prompt(prompt)
      assert.equal(turn.aborted, false, `${stage} turn aborted`)
      assert.equal(turn.toolTraces.length, 0, `${stage} re-executed a historical read`)
      const requests = provider.getState().requests.slice(start)
      assert.equal(requests.length, 1, `${stage} expected one continuation request`)
      assert.ok(
        !requests[0].messages.some((message) => message.replay?.responseId === previousResponseId),
        `${stage} leaked the pre-compaction continuation`
      )
      return inspectHistory(requests[0].messages, stage, [...previous, `user/${prompt}`])
    }

    const session = await createAgentSession(options)
    let checkpoint
    let continued
    try {
      await session.prompt(`HISTORY_OLD. ${constraint}`)
      const read = await session.prompt('HISTORY_READ')
      assert.deepEqual(
        read.toolTraces.map((trace) => trace.toolCallId),
        ['read-ledger']
      )
      assert.equal(session.history.messages().at(-1)?.replay?.responseId, previousResponseId)
      const compact = await session.history.compact({ keepRecentTokens: 2048 })
      assert.ok(compact.compacted, 'History probe requires a real compaction')
      checkpoint = session.history.tree.leafId
      assert.ok(checkpoint)
      continued = await inspectTurn(session, 'continued', 'HISTORY_CONTINUE')
    } finally {
      await session.dispose()
    }

    const reopened = await createAgentSession(options)
    try {
      const resumed = await inspectTurn(reopened, 'resumed', 'HISTORY_RESUME', [
        'user/HISTORY_CONTINUE',
        'assistant/HISTORY_MAIN'
      ])
      reopened.history.branch(checkpoint)
      const branched = await inspectTurn(reopened, 'branched', 'HISTORY_BRANCH')
      return { continued, resumed, branched }
    } finally {
      await reopened.dispose()
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
