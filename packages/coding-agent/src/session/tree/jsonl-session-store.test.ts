import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChatProviderMessage } from '@mico/ai-providers'
import { afterEach, describe, expect, it } from 'vitest'
import { toProviderCheckpointContext } from '../../context/assembly/provider-messages'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { JsonlSessionStore } from './jsonl-session-store'
import { SessionTree } from './session-tree'

const createTempDir = (): Promise<string> => createTemporaryWorkspace('mico-jsonl-session-')

afterEach(removeTemporaryPaths)

function userMsg(text: string): ChatProviderMessage {
  return { role: 'user', parts: [{ type: 'text', text }] }
}

function assistantMsg(text: string): ChatProviderMessage {
  return { role: 'assistant', parts: [{ type: 'text', text }] }
}

describe('JsonlSessionStore', () => {
  it('user opens a new JsonlSessionStore when no messages exist yet, then disk creation stays lazy until first appendMessage', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'nested', 'deep', 'session.jsonl')

    const store = await JsonlSessionStore.open(filePath, {
      id: 'sess-lazy',
      cwd: '/workspace/demo',
      title: 'Lazy session'
    })

    expect(store.filePath).toBe(filePath)
    expect(existsSync(filePath)).toBe(false)
    expect(existsSync(join(dir, 'nested'))).toBe(false)

    await store.appendBranchSummary({ fromId: 'root', summary: 'Deferred before first message' })
    expect(existsSync(filePath)).toBe(false)

    const msg = await store.appendMessage(userMsg('first prompt'))
    expect(existsSync(filePath)).toBe(true)

    const lines = (await readFile(filePath, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(3)
    expect(store.tree.leafId).toBe(msg.id)
  })

  it('user flushes an empty JsonlSessionStore when forcing early persistence, then reopening restores the header cleanly', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'early', 'empty.jsonl')

    const store = await JsonlSessionStore.open(filePath, {
      id: 'sess-empty',
      cwd: null,
      title: 'Empty session'
    })
    await store.flush()
    expect(existsSync(filePath)).toBe(true)

    const reloaded = await JsonlSessionStore.open(filePath)
    expect(reloaded.tree.header.id).toBe('sess-empty')
    expect(reloaded.tree.header.title).toBe('Empty session')
    expect(reloaded.tree.size).toBe(0)
    expect(reloaded.tree.leafId).toBeNull()
  })

  it('user appends branches, compactions, and labels when persisting to JSONL, then reopening preserves full tree and replay', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'session.jsonl')

    let seq = 0
    const store = await JsonlSessionStore.open(filePath, {
      id: 'sess-full',
      cwd: '/workspace/project',
      title: 'Full session',
      createId: () => `entry-${++seq}`
    })

    const m1 = await store.appendMessage(userMsg('step 1'), {
      displayMessage: { role: 'user', parts: [{ type: 'text', text: 'step 1' }] },
      requestId: 'req-1'
    })
    const m2 = await store.appendMessage(assistantMsg('reply 1'))
    const m3 = await store.appendMessage(userMsg('step 2'))
    await store.appendLabel(m1.id, 'root-checkpoint')
    await store.appendCompaction({
      summary: 'Summary before step 2',
      firstKeptEntryId: m3.id,
      tokensBefore: 400,
      trigger: 'auto',
      readFiles: ['src/index.ts']
    })
    const m4 = await store.appendMessage(assistantMsg('reply 2'))

    await store.branch(m2.id)
    await store.appendBranchSummary({
      fromId: m4.id,
      summary: 'Explored branch A first'
    })
    const altMsg = await store.appendMessage(userMsg('branch B prompt'))

    const expectedActiveReplay = store.buildReplayMessages()
    const expectedCompactedReplay = store.buildReplayMessages(m4.id)

    const reloaded = await JsonlSessionStore.open(filePath)
    expect(reloaded.tree.header.id).toBe('sess-full')
    expect(reloaded.tree.size).toBe(store.tree.size)
    expect(reloaded.tree.getLeaves().map((entry) => entry.id)).toEqual(
      store.tree.getLeaves().map((entry) => entry.id)
    )
    expect(reloaded.tree.getLabel(m1.id)).toBe('root-checkpoint')
    expect(reloaded.buildReplayMessages()).toEqual(expectedActiveReplay)
    expect(reloaded.buildReplayMessages(m4.id)).toEqual([
      toProviderCheckpointContext('Summary before step 2'),
      userMsg('step 2'),
      assistantMsg('reply 2')
    ])
    expect(reloaded.buildReplayMessages(m4.id)).toEqual(expectedCompactedReplay)
    expect(reloaded.tree.getEntry(altMsg.id)?.type).toBe('message')
  })

  it('user appends to an existing JSONL file when it lacks a trailing newline, then the new entry starts on a clean line', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'no-newline.jsonl')
    const header = JSON.stringify({
      type: 'session',
      version: 1,
      id: 'sess-nl',
      cwd: null,
      createdAt: 100
    })
    await writeFile(filePath, header, 'utf8')

    const store = await JsonlSessionStore.open(filePath)
    await store.appendMessage(userMsg('appended cleanly'))

    const reloaded = await JsonlSessionStore.open(filePath)
    expect(reloaded.tree.size).toBe(1)
    expect(reloaded.buildReplayMessages()).toEqual([userMsg('appended cleanly')])
  })

  it('user encounters a disk write failure when appending incrementally, then in-memory tree state rolls back cleanly', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'readonly.jsonl')

    const store = await JsonlSessionStore.open(filePath, { id: 'sess-rollback' })
    const m1 = await store.appendMessage(userMsg('persisted message'))
    expect(store.tree.size).toBe(1)
    expect(store.tree.leafId).toBe(m1.id)

    await chmod(filePath, 0o444)
    try {
      await expect(store.appendMessage(userMsg('should fail'))).rejects.toMatchObject({
        code: expect.stringMatching(/^(EACCES|EPERM)$/),
        path: filePath
      })
      expect(store.tree.size).toBe(1)
      expect(store.tree.leafId).toBe(m1.id)
      expect(store.buildReplayMessages()).toEqual([userMsg('persisted message')])
    } finally {
      await chmod(filePath, 0o644)
    }

    const m2 = await store.appendMessage(assistantMsg('recovered after chmod'))
    expect(store.tree.size).toBe(2)
    expect(store.tree.leafId).toBe(m2.id)
  })

  it('user hits an initial write failure when target path is a directory, then lazy tree state rolls back to empty', async () => {
    const dir = await createTempDir()
    const nestedDirPath = join(dir, 'as-dir.jsonl')
    const store = await JsonlSessionStore.open(nestedDirPath, { id: 'sess-dir-fail' })
    await mkdir(nestedDirPath)

    await expect(store.appendMessage(userMsg('cannot write to dir'))).rejects.toThrow(
      /EISDIR|directory/i
    )
    expect(store.tree.size).toBe(0)
    expect(store.tree.leafId).toBeNull()
    expect((await stat(nestedDirPath)).isDirectory()).toBe(true)
  })

  it('user opens a corrupted JSONL file when loading an existing session, then open rejects with a parse error', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'corrupt.jsonl')
    await writeFile(filePath, 'not valid json\n', 'utf8')

    await expect(JsonlSessionStore.open(filePath)).rejects.toThrow('Invalid JSONL at line 1')
  })

  it('user branches between concurrent appends when persisting to JSONL, then sibling lineage survives in memory and on reload', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'concurrent-branch.jsonl')
    let seq = 0
    const store = await JsonlSessionStore.open(filePath, {
      id: 'sess-branch-race',
      createId: () => `e-${++seq}`
    })

    const root = await store.appendMessage(userMsg('root'))
    const p1 = store.appendMessage(assistantMsg('branch A'))
    expect(store.branch(root.id)).toBeUndefined()
    const p2 = store.appendMessage(assistantMsg('branch B'))

    const [branchA, branchB] = await Promise.all([p1, p2])

    expect(branchA.parentId).toBe(root.id)
    expect(branchB.parentId).toBe(root.id)
    expect(store.tree.leafId).toBe(branchB.id)
    expect(store.tree.getChildren(root.id).map((entry) => entry.id)).toEqual([
      branchA.id,
      branchB.id
    ])
    expect(store.buildReplayMessages()).toEqual([userMsg('root'), assistantMsg('branch B')])
    expect(store.buildReplayMessages(branchA.id)).toEqual([
      userMsg('root'),
      assistantMsg('branch A')
    ])

    const reloaded = await JsonlSessionStore.open(filePath)
    expect(reloaded.tree.getChildren(root.id).map((entry) => entry.id)).toEqual([
      branchA.id,
      branchB.id
    ])
    expect(reloaded.tree.getLeaves().map((entry) => entry.id)).toEqual([branchA.id, branchB.id])
    expect(reloaded.buildReplayMessages(branchA.id)).toEqual([
      userMsg('root'),
      assistantMsg('branch A')
    ])
    expect(reloaded.buildReplayMessages(branchB.id)).toEqual([
      userMsg('root'),
      assistantMsg('branch B')
    ])
  })

  it('user branches to another leaf when an in-flight append fails on disk, then rollback removes only the failed entry', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'rollback-branch.jsonl')
    let seq = 0
    const store = await JsonlSessionStore.open(filePath, {
      id: 'sess-rollback-branch',
      createId: () => `e-${++seq}`
    })

    const root = await store.appendMessage(userMsg('root'))
    const branchA = await store.appendMessage(assistantMsg('branch A'))
    await store.branch(root.id)
    const branchB = await store.appendMessage(assistantMsg('branch B'))
    expect(store.tree.leafId).toBe(branchB.id)

    await chmod(filePath, 0o444)
    try {
      const failedAppend = store.appendMessage(userMsg('should fail on branch B'))
      expect(store.branch(branchA.id)).toBeUndefined()

      await expect(failedAppend).rejects.toMatchObject({
        code: expect.stringMatching(/^(EACCES|EPERM)$/),
        path: filePath
      })
      expect(store.tree.leafId).toBe(branchA.id)
      expect(store.tree.size).toBe(3)
      expect(store.tree.getChildren(branchB.id)).toEqual([])
      expect(store.buildReplayMessages()).toEqual([userMsg('root'), assistantMsg('branch A')])
    } finally {
      await chmod(filePath, 0o644)
    }

    const followUp = await store.appendMessage(userMsg('continue on branch A'))
    expect(followUp.parentId).toBe(branchA.id)

    const reloaded = await JsonlSessionStore.open(filePath)
    expect(reloaded.tree.size).toBe(4)
    expect(reloaded.buildReplayMessages(followUp.id)).toEqual([
      userMsg('root'),
      assistantMsg('branch A'),
      userMsg('continue on branch A')
    ])
  })

  it('user switches branches when a summary write fails, then the next message continues from the chosen target', async () => {
    const filePath = join(await createTempDir(), 'branch-rollback.jsonl')
    const store = await JsonlSessionStore.open(filePath)
    const anchor = await store.appendMessage(userMsg('root'))
    const abandoned = await store.appendMessage(assistantMsg('dead end'))

    await chmod(filePath, 0o444)
    try {
      await expect(
        store.branch(anchor.id, { lesson: 'Try another approach.' })
      ).rejects.toMatchObject({
        code: expect.stringMatching(/^(EACCES|EPERM)$/),
        path: filePath
      })
    } finally {
      await chmod(filePath, 0o644)
    }

    expect(store.tree.leafId).toBe(anchor.id)
    expect(store.tree.getChildren(anchor.id)).toEqual([abandoned])
    const next = await store.appendMessage(assistantMsg('new approach'))
    expect(next.parentId).toBe(anchor.id)
    const reloaded = await JsonlSessionStore.open(filePath)
    expect(reloaded.buildReplayMessages()).toEqual([userMsg('root'), assistantMsg('new approach')])
  })

  it('user switches branches with summary options on a JSONL store when abandoning a dead end, then branch summary persists across reload', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'branch-lesson.jsonl')
    const store = await JsonlSessionStore.open(filePath, { id: 'sess-lesson' })

    const anchor = await store.appendMessage(userMsg('Investigate timeout'))
    await store.appendMessage(assistantMsg('Tried polling loop.'))
    await store.appendMessage({
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'Bash',
          output: 'ETIMEDOUT while waiting on socket',
          isError: true
        }
      ]
    })

    const summaryEntry = await store.branch(anchor.id, {
      lesson: 'Polling loop starved event loop.',
      summarizeAbandonedBranch: true
    })
    expect(summaryEntry?.type).toBe('branch_summary')

    const reloaded = await JsonlSessionStore.open(filePath)
    const replay = reloaded.buildReplayMessages()
    expect(replay).toHaveLength(2)
    const summaryText = replay[1]?.parts[0]?.type === 'text' ? replay[1].parts[0].text : ''
    expect(summaryText).toContain('[Branch summary]')
    expect(summaryText).toContain('Polling loop starved event loop.')
    expect(summaryText).toContain('ETIMEDOUT while waiting on socket')
  })

  it('user appends directly to store.tree when using persistEntry, then lazy creation, reload, and rollback work identically', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'persist-entry.jsonl')
    const store = await JsonlSessionStore.open(filePath, { id: 'sess-persist-entry' })

    const deferredSummary = store.tree.appendBranchSummary({
      fromId: 'root',
      summary: 'Deferred summary'
    })
    await expect(store.persistEntry(deferredSummary)).resolves.toBe(deferredSummary)
    expect(existsSync(filePath)).toBe(false)

    const m1 = store.tree.appendMessage(userMsg('first direct message'))
    await expect(store.persistEntry(m1)).resolves.toBe(m1)
    expect(existsSync(filePath)).toBe(true)

    const m2 = store.tree.appendMessage(assistantMsg('second direct message'))
    await expect(store.persistEntry(m2)).resolves.toBe(m2)

    await chmod(filePath, 0o444)
    try {
      const m3 = store.tree.appendMessage(userMsg('fails to persist'))
      await expect(store.persistEntry(m3)).rejects.toMatchObject({
        code: expect.stringMatching(/^(EACCES|EPERM)$/),
        path: filePath
      })
      expect(store.tree.getEntry(m3.id)).toBeUndefined()
      expect(store.tree.leafId).toBe(m2.id)
    } finally {
      await chmod(filePath, 0o644)
    }

    const reloaded = await JsonlSessionStore.open(filePath)
    expect(reloaded.tree.size).toBe(3)
    expect(reloaded.buildReplayMessages()).toEqual([
      userMsg('[Branch summary]\nDeferred summary'),
      userMsg('first direct message'),
      assistantMsg('second direct message')
    ])
  })

  it('user passes a foreign or cloned entry to persistEntry when persisting, then an error is thrown without writing', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'foreign-entry.jsonl')
    const store = await JsonlSessionStore.open(filePath, { id: 'sess-own' })

    const otherTree = new SessionTree({ id: 'sess-other' })
    const foreignEntry = otherTree.appendMessage(userMsg('from another tree'))

    expect(() => store.persistEntry(foreignEntry)).toThrow(
      `Session entry does not belong to this store: ${foreignEntry.id}`
    )
    expect(existsSync(filePath)).toBe(false)

    const ownEntry = store.tree.appendMessage(userMsg('own entry'))
    const clonedEntry = structuredClone(ownEntry)
    expect(() => store.persistEntry(clonedEntry)).toThrow(
      `Session entry does not belong to this store: ${clonedEntry.id}`
    )
    expect(existsSync(filePath)).toBe(false)
  })
})
