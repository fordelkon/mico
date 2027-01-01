import type { ChatProviderMessage } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { toProviderCheckpointContext } from '../context/assembly/provider-messages'
import { SessionTree } from './session-tree'

function createTree() {
  let seq = 0
  let clock = 1_000
  return new SessionTree({
    id: 'session-1',
    cwd: '/workspace/demo',
    title: 'Demo Session',
    createId: () => `e-${++seq}`,
    now: () => (clock += 10)
  })
}

function userMsg(text: string): ChatProviderMessage {
  return { role: 'user', parts: [{ type: 'text', text }] }
}

function assistantMsg(text: string): ChatProviderMessage {
  return { role: 'assistant', parts: [{ type: 'text', text }] }
}

describe('SessionTree', () => {
  it('user appends messages linearly when building a session, then parent links, leafId, size, and replay match order', () => {
    const tree = createTree()

    expect(tree.header).toEqual({
      type: 'session',
      version: 1,
      id: 'session-1',
      cwd: '/workspace/demo',
      createdAt: 1_010,
      title: 'Demo Session'
    })
    expect(tree.leafId).toBeNull()
    expect(tree.size).toBe(0)

    const e1 = tree.appendMessage(userMsg('hello'), {
      displayMessage: { role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      requestId: 'req-1'
    })
    const e2 = tree.appendMessage(assistantMsg('hi there'))

    expect(e1.parentId).toBeNull()
    expect(e2.parentId).toBe(e1.id)
    expect(tree.leafId).toBe(e2.id)
    expect(tree.size).toBe(2)
    expect(tree.getEntry(e1.id)).toEqual(e1)
    expect(tree.getBranch().map((entry) => entry.id)).toEqual([e1.id, e2.id])
    expect(tree.getChildren(null).map((entry) => entry.id)).toEqual([e1.id])
    expect(tree.getLeaves().map((entry) => entry.id)).toEqual([e2.id])
    expect(tree.buildReplayMessages()).toEqual([userMsg('hello'), assistantMsg('hi there')])
  })

  it('user branches to an earlier entry when exploring alternatives, then sibling subtrees stay isolated and leaves track both paths', () => {
    const tree = createTree()
    const root = tree.appendMessage(userMsg('start'))
    const a1 = tree.appendMessage(assistantMsg('path A'))

    tree.branch(root.id)
    const b1 = tree.appendMessage(assistantMsg('path B'))
    const b2 = tree.appendMessage(userMsg('continue B'))

    expect(tree.getChildren(root.id).map((entry) => entry.id)).toEqual([a1.id, b1.id])
    expect(tree.getLeaves().map((entry) => entry.id)).toEqual([a1.id, b2.id])
    expect(tree.buildReplayMessages()).toEqual([
      userMsg('start'),
      assistantMsg('path B'),
      userMsg('continue B')
    ])
    expect(tree.buildReplayMessages(a1.id)).toEqual([userMsg('start'), assistantMsg('path A')])

    tree.branch(null)
    const freshRoot = tree.appendMessage(userMsg('new root'))
    expect(freshRoot.parentId).toBeNull()
    expect(tree.buildReplayMessages()).toEqual([userMsg('new root')])
    expect(tree.buildReplayMessages(null)).toEqual([])
  })

  it('user attempts to branch to an unknown entry when navigating, then an error is thrown', () => {
    const tree = createTree()
    tree.appendMessage(userMsg('hello'))

    expect(() => tree.branch('missing-id')).toThrow('Session tree entry does not exist')
  })

  it('user attaches labels on branches when bookmarking entries, then current-branch labels take precedence with global fallback', () => {
    const tree = createTree()
    const m1 = tree.appendMessage(userMsg('base'))
    const m2 = tree.appendMessage(assistantMsg('branch A reply'))
    tree.appendLabel(m1.id, 'label-from-A')
    const branchALeaf = tree.appendLabel(m2.id, 'only-on-A')

    tree.branch(m1.id)
    tree.appendMessage(assistantMsg('branch B reply'))
    expect(tree.getLabel(m1.id)).toBe('label-from-A')
    expect(tree.getLabel(m2.id)).toBe('only-on-A')

    tree.appendLabel(m1.id, 'label-from-B')
    expect(tree.getLabel(m1.id)).toBe('label-from-B')

    tree.branch(branchALeaf.id)
    expect(tree.getLabel(m1.id)).toBe('label-from-A')
    expect(tree.getLabel('nonexistent')).toBeUndefined()
  })

  it('user applies context edits when pruning or rewriting replay, then raw tree entries stay untouched while latest edit wins', () => {
    const tree = createTree()
    const m1 = tree.appendMessage(userMsg('first'))
    const m2 = tree.appendMessage(assistantMsg('verbose output'))
    const m3 = tree.appendMessage(userMsg('follow up'))

    tree.appendContextEdit(m2.id, assistantMsg('short output'))
    expect(tree.buildReplayMessages()).toEqual([
      userMsg('first'),
      assistantMsg('short output'),
      userMsg('follow up')
    ])

    tree.appendContextEdit(m2.id, null)
    expect(tree.buildReplayMessages()).toEqual([userMsg('first'), userMsg('follow up')])

    const stored = tree.getEntry(m2.id)
    expect(stored).toMatchObject({
      type: 'message',
      message: assistantMsg('verbose output')
    })
    expect(m1.id).toBe('e-1')
    expect(m3.id).toBe('e-3')
  })

  it('user compacts a branch when keeping a recent suffix, then replay emits checkpoint summary followed by kept and subsequent entries', () => {
    const tree = createTree()
    const m1 = tree.appendMessage(userMsg('turn 1'))
    const m2 = tree.appendMessage(assistantMsg('reply 1'))
    const m3 = tree.appendMessage(userMsg('turn 2'))
    const m4 = tree.appendMessage(assistantMsg('reply 2'))

    tree.appendCompaction({
      summary: 'Summary of turn 1',
      firstKeptEntryId: m3.id,
      tokensBefore: 1200,
      trigger: 'auto',
      readFiles: ['src/a.ts'],
      modifiedFiles: ['src/b.ts']
    })

    const m5 = tree.appendMessage(userMsg('turn 3'))
    expect(tree.buildReplayMessages()).toEqual([
      toProviderCheckpointContext('Summary of turn 1'),
      userMsg('turn 2'),
      assistantMsg('reply 2'),
      userMsg('turn 3')
    ])

    tree.appendCompaction({
      summary: 'Summary of turns 1 through 3',
      firstKeptEntryId: null,
      tokensBefore: 2400,
      trigger: 'manual'
    })
    const m6 = tree.appendMessage(userMsg('turn 4'))

    expect(tree.buildReplayMessages()).toEqual([
      toProviderCheckpointContext('Summary of turns 1 through 3'),
      userMsg('turn 4')
    ])
    expect(tree.getEntry(m1.id)?.id).toBe(m1.id)
    expect(tree.getEntry(m2.id)?.id).toBe(m2.id)
    expect(tree.getEntry(m4.id)?.id).toBe(m4.id)
    expect(tree.getEntry(m5.id)?.id).toBe(m5.id)
    expect(tree.getEntry(m6.id)?.id).toBe(m6.id)
  })

  it('user compacts a branch with OpenAI Responses turns when retaining a tail, then pre-checkpoint IDs clear and later IDs stay', () => {
    const tree = createTree()
    tree.appendMessage(userMsg('turn 1'))
    tree.appendMessage({
      role: 'assistant',
      provider: 'openai-responses',
      replay: { provider: 'openai-responses', responseId: 'resp-covered' },
      parts: [{ type: 'text', text: 'covered reply' }]
    })

    const keptUser = tree.appendMessage(userMsg('turn 2'))
    const keptOpenAi = tree.appendMessage({
      role: 'assistant',
      provider: 'openai-responses',
      modelId: 'gpt-5',
      replay: { provider: 'openai-responses', responseId: 'resp-pre-tail' },
      providerMetadata: { custom: { trace: 'keep-me' } },
      parts: [
        {
          type: 'reasoning',
          text: 'internal reasoning',
          signature: 'sig-keep',
          providerMetadata: { openai: { itemId: 'rs-1' } }
        },
        { type: 'text', text: 'retained reply' }
      ]
    })
    const keptAnthropic = tree.appendMessage({
      role: 'assistant',
      provider: 'anthropic-compatible',
      replay: {
        provider: 'anthropic-compatible',
        reasoningSignatures: { '0': 'anth-sig' }
      },
      parts: [{ type: 'text', text: 'anthropic reply' }]
    })

    // Before compaction exists on the branch, continuation IDs remain intact.
    expect(tree.buildReplayMessages(keptOpenAi.id)[3]).toMatchObject({
      role: 'assistant',
      replay: { provider: 'openai-responses', responseId: 'resp-pre-tail' }
    })

    const compaction = tree.appendCompaction({
      summary: 'Summary of turn 1',
      firstKeptEntryId: keptUser.id,
      tokensBefore: 1_000,
      trigger: 'auto'
    })
    const postUser = tree.appendMessage(userMsg('turn 3'))
    const postOpenAi = tree.appendMessage({
      role: 'assistant',
      provider: 'openai-responses',
      replay: { provider: 'openai-responses', responseId: 'resp-post-checkpoint' },
      parts: [{ type: 'text', text: 'post-checkpoint reply' }]
    })

    const bindings = tree.buildReplayBindings()
    expect(bindings.map((binding) => binding.entryId)).toEqual([
      compaction.id,
      keptUser.id,
      keptOpenAi.id,
      keptAnthropic.id,
      postUser.id,
      postOpenAi.id
    ])
    expect(tree.buildReplayMessages()).toEqual(bindings.map((binding) => binding.message))

    const replayedTailOpenAi = bindings[2]?.message
    expect(replayedTailOpenAi).toEqual({
      role: 'assistant',
      provider: 'openai-responses',
      modelId: 'gpt-5',
      providerMetadata: { custom: { trace: 'keep-me' } },
      parts: [
        {
          type: 'reasoning',
          text: 'internal reasoning',
          signature: 'sig-keep',
          providerMetadata: { openai: { itemId: 'rs-1' } }
        },
        { type: 'text', text: 'retained reply' }
      ]
    })
    expect('replay' in replayedTailOpenAi).toBe(false)

    // Non-OpenAI-Responses continuation metadata and post-checkpoint IDs survive unchanged.
    expect(bindings[3]?.message).toMatchObject({
      role: 'assistant',
      replay: {
        provider: 'anthropic-compatible',
        reasoningSignatures: { '0': 'anth-sig' }
      }
    })
    expect(bindings[5]?.message).toMatchObject({
      role: 'assistant',
      replay: { provider: 'openai-responses', responseId: 'resp-post-checkpoint' }
    })

    // Raw stored tree entry stays unmutated.
    expect(tree.getEntry(keptOpenAi.id)).toMatchObject({
      type: 'message',
      message: {
        replay: { provider: 'openai-responses', responseId: 'resp-pre-tail' }
      }
    })
  })

  it('user records a branch summary and metadata when switching branches, then replay includes formatted branch summary and ignores metadata', () => {
    const tree = createTree()
    const root = tree.appendMessage(userMsg('explore approach 1'))
    const abandoned = tree.appendMessage(assistantMsg('dead end'))

    tree.branch(root.id)
    tree.appendMetadata('model', { id: 'qwen3', temp: 0 })
    tree.appendBranchSummary({
      fromId: abandoned.id,
      summary: 'Approach 1 failed due to missing dependency.',
      readFiles: ['package.json']
    })
    tree.appendMessage(userMsg('try approach 2'))

    expect(tree.buildReplayMessages()).toEqual([
      userMsg('explore approach 1'),
      userMsg('[Branch summary]\nApproach 1 failed due to missing dependency.'),
      userMsg('try approach 2')
    ])
  })

  it('user serializes and restores a complex tree when round-tripping through JSONL, then structure, replay, and labels match', () => {
    const tree = createTree()
    const m1 = tree.appendMessage(userMsg('hello'), {
      displayMessage: { role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      requestId: 'req-1'
    })
    const m2 = tree.appendMessage(assistantMsg('world'))
    tree.appendLabel(m1.id, 'origin')
    tree.appendMetadata('profile', { provider: 'ollama', model: 'qwen3' })
    tree.appendCompaction({
      summary: 'Compact summary',
      firstKeptEntryId: m2.id,
      tokensBefore: 500,
      trigger: 'manual',
      modifiedFiles: ['a.ts']
    })
    const m3 = tree.appendMessage(userMsg('after compact'))
    tree.branch(m1.id)
    const alt = tree.appendBranchSummary({ fromId: m3.id, summary: 'Earlier branch summary' })
    tree.appendContextEdit(m1.id, userMsg('edited hello'))

    const jsonl = tree.serializeJsonl()
    const restored = SessionTree.fromJsonl(jsonl)

    expect(restored.header).toEqual(tree.header)
    expect(restored.size).toBe(tree.size)
    expect(restored.leafId).toBe(tree.leafId)
    expect(restored.getLeaves().map((entry) => entry.id)).toEqual(
      tree.getLeaves().map((entry) => entry.id)
    )
    expect(restored.getLabel(m1.id)).toBe('origin')
    expect(restored.buildReplayMessages()).toEqual(tree.buildReplayMessages())
    expect(restored.buildReplayMessages(m3.id)).toEqual(tree.buildReplayMessages(m3.id))
    expect(restored.getEntry(alt.id)?.type).toBe('branch_summary')
  })

  it('user loads malformed JSONL when restoring a session, then invalid headers, JSON, or broken references are rejected', () => {
    expect(() => SessionTree.fromJsonl('')).toThrow('empty session JSONL')
    expect(() => SessionTree.fromJsonl('{bad json')).toThrow('Invalid JSONL at line 1')
    expect(() =>
      SessionTree.fromJsonl(
        JSON.stringify({ type: 'session', version: 2, id: 's', cwd: null, createdAt: 1 })
      )
    ).toThrow(/expected 1|invalid/i)

    const validHeader = JSON.stringify({
      type: 'session',
      version: 1,
      id: 's1',
      cwd: null,
      createdAt: 1
    })

    const orphanEntry = JSON.stringify({
      type: 'message',
      id: 'e1',
      parentId: 'missing-parent',
      timestamp: 2,
      message: userMsg('orphan')
    })
    expect(() => SessionTree.fromJsonl(`${validHeader}\n${orphanEntry}\n`)).toThrow(
      'Parent session tree entry does not exist'
    )

    const validEntry = JSON.stringify({
      type: 'message',
      id: 'e1',
      parentId: null,
      timestamp: 2,
      message: userMsg('ok')
    })
    expect(() => SessionTree.fromJsonl(`${validHeader}\n${validEntry}\n${validEntry}\n`)).toThrow(
      'Duplicate session tree entry id'
    )

    const badLabel = JSON.stringify({
      type: 'label',
      id: 'e2',
      parentId: 'e1',
      timestamp: 3,
      targetId: 'no-such-entry',
      label: 'bad'
    })
    expect(() => SessionTree.fromJsonl(`${validHeader}\n${validEntry}\n${badLabel}\n`)).toThrow(
      'missing targetId'
    )
  })

  it('user collects abandoned entries across sibling branches when computing LCA, then only abandoned subtree entries return in order', () => {
    const tree = createTree()
    const root = tree.appendMessage(userMsg('root'))
    const lca = tree.appendMessage(assistantMsg('shared ancestor'))
    const a1 = tree.appendMessage(userMsg('dead end step 1'))
    const a2 = tree.appendMessage(assistantMsg('dead end step 2'))

    tree.branch(lca.id)
    const b1 = tree.appendMessage(userMsg('target branch'))

    const fromA = tree.collectAbandonedBranch(a2.id, b1.id)
    expect(fromA.commonAncestorId).toBe(lca.id)
    expect(fromA.entries.map((entry) => entry.id)).toEqual([a1.id, a2.id])

    const toRootNull = tree.collectAbandonedBranch(a2.id, null)
    expect(toRootNull.commonAncestorId).toBeNull()
    expect(toRootNull.entries.map((entry) => entry.id)).toEqual([root.id, lca.id, a1.id, a2.id])

    const descendantTarget = tree.collectAbandonedBranch(lca.id, a2.id)
    expect(descendantTarget.commonAncestorId).toBe(lca.id)
    expect(descendantTarget.entries).toEqual([])
  })

  it('user branches with lesson and summarizeAbandonedBranch when leaving a failed path, then replay includes dead-end summary', () => {
    const tree = createTree()
    const anchor = tree.appendMessage(userMsg('Fix parser edge cases'))
    tree.appendMessage({
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Trying naive split approach.' },
        {
          type: 'tool-call',
          toolCallId: 'tc-edit',
          toolName: 'Edit',
          argumentsJson: JSON.stringify({ file_path: 'src/parser.ts' })
        },
        {
          type: 'tool-call',
          toolCallId: 'tc-bash',
          toolName: 'Bash',
          argumentsJson: JSON.stringify({ command: 'node --test' })
        }
      ]
    })
    const failedLeaf = tree.appendMessage({
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: 'tc-edit',
          toolName: 'Edit',
          output: 'edited',
          isError: false
        },
        {
          type: 'tool-result',
          toolCallId: 'tc-bash',
          toolName: 'Bash',
          output: 'AssertionError: expected CRLF tokens to survive',
          isError: true
        }
      ]
    })

    const summaryEntry = tree.branch(anchor.id, {
      lesson: 'Naive split breaks quoted CRLF strings.',
      summarizeAbandonedBranch: true
    })

    expect(summaryEntry).toBeDefined()
    expect(summaryEntry?.fromId).toBe(failedLeaf.id)
    expect(summaryEntry?.parentId).toBe(anchor.id)
    expect(summaryEntry?.modifiedFiles).toEqual(['src/parser.ts'])
    expect(summaryEntry?.summary).toContain('Naive split breaks quoted CRLF strings.')
    expect(summaryEntry?.summary).toContain('src/parser.ts')
    expect(summaryEntry?.summary).toContain('Bash: AssertionError: expected CRLF tokens to survive')

    const replay = tree.buildReplayMessages()
    expect(replay).toHaveLength(2)
    expect(replay[1]?.role).toBe('user')
    const replayText = replay[1]?.parts[0]?.type === 'text' ? replay[1].parts[0].text : ''
    expect(replayText).toContain('[Branch summary]')
    expect(replayText).toContain('Naive split breaks quoted CRLF strings.')
  })
})
