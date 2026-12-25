import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolExecution } from '@mico/agent-core'
import type { JsonObject } from '@mico/ai-providers'
import {
  createWorkspaceTools,
  type MemoryContext,
  type MemoryRememberInput,
  type ToolApprovalRequest
} from '@mico/coding-agent'
import type { PermissionMode } from '@mico/coding-agent/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'
import { Memories } from './index'

const preference = {
  scope: 'user',
  key: 'answer-language',
  category: 'user',
  summary: 'Answer in Chinese.',
  content: 'The user prefers answers in Chinese.'
} satisfies MemoryRememberInput
const permissionModes: PermissionMode[] = ['default', 'acceptEdits']

function outputOf(execution: ToolExecution): JsonObject {
  return z.record(z.string(), z.json()).parse(JSON.parse(execution.result.output))
}

describe('Memory tools', () => {
  const directories: string[] = []
  const owners: Memories[] = []

  afterEach(async () => {
    for (const owner of owners.splice(0)) owner.close()
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
    )
  })

  async function createMemory(): Promise<{
    owner: Memories
    directory: string
    memory: MemoryContext
  }> {
    const directory = await mkdtemp(join(tmpdir(), 'mico-memory-tools-'))
    directories.push(directory)
    const owner = new Memories({ directory })
    owners.push(owner)
    return { owner, directory, memory: owner.openContext({ projectId: 'project-a' }) }
  }

  it('user receives a proposed quote when saving a preference, then only an exact excerpt reaches approval', async () => {
    const { owner } = await createMemory()
    const memory = owner.openContext({
      projectId: 'project-a',
      sourceText: 'Please answer in Chinese.'
    })
    const prompts: string[] = []
    const tools = createWorkspaceTools(null, {
      memory,
      requestApproval: async (request) => {
        prompts.push(request.toolCallId)
        return true
      }
    })
    const save = (toolCallId: string, sourceQuote: string) =>
      tools.execute(
        { toolCallId, toolName: 'RememberMemory', input: { ...preference, sourceQuote } },
        new AbortController().signal
      )
    expect((await save('fabricated', 'Always answer in English.')).result.isError).toBe(true)
    expect((await save('real', 'answer in Chinese.')).result.isError).toBe(false)
    expect(prompts).toEqual(['real'])
  })

  it('user approves memory tools when saving and revising a preference, then forgetting removes the committed record', async () => {
    const { memory, directory } = await createMemory()
    const approvals: ToolApprovalRequest[] = []
    const tools = createWorkspaceTools(null, {
      memory,
      requestApproval: async (request) => {
        approvals.push(request)
        return true
      }
    })
    const results = await tools.executeBatch(
      [
        { toolCallId: 'create', toolName: 'RememberMemory', input: preference },
        { toolCallId: 'find-created', toolName: 'SearchMemory', input: { query: 'Chinese' } },
        {
          toolCallId: 'update',
          toolName: 'RememberMemory',
          input: { ...preference, summary: 'Answer briefly in Chinese.', expectedRevision: 1 }
        },
        { toolCallId: 'find-updated', toolName: 'SearchMemory', input: { query: 'Chinese' } },
        {
          toolCallId: 'forget',
          toolName: 'ForgetMemory',
          input: { scope: 'user', key: preference.key, expectedRevision: 2 }
        },
        { toolCallId: 'find-deleted', toolName: 'SearchMemory', input: { query: 'Chinese' } }
      ],
      new AbortController().signal
    )

    expect(results.map(({ result }) => result.isError)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false
    ])
    expect(outputOf(results[0])).toEqual({
      scope: 'user',
      key: preference.key,
      revision: 1,
      deleted: false
    })
    expect(outputOf(results[1])).toMatchObject({
      records: [{ scope: 'user', key: preference.key, revision: 1, content: preference.content }]
    })
    expect(outputOf(results[2])).toEqual({
      scope: 'user',
      key: preference.key,
      revision: 2,
      deleted: false
    })
    expect(outputOf(results[3])).toMatchObject({
      records: [{ summary: 'Answer briefly in Chinese.', revision: 2 }]
    })
    expect(outputOf(results[4])).toEqual({
      scope: 'user',
      key: preference.key,
      revision: 3,
      deleted: true
    })
    expect(outputOf(results[5])).toMatchObject({
      records: [],
      truncated: false,
      abstained: true,
      unmatchedTerms: ['chinese'],
      corpusMissing: ['chinese'],
      termFrequencies: { chinese: 0 },
      hints: expect.arrayContaining([expect.stringContaining('chinese')])
    })
    expect(approvals.map(({ toolName }) => toolName)).toEqual([
      'RememberMemory',
      'RememberMemory',
      'ForgetMemory'
    ])
    expect(approvals.every(({ reason }) => reason.includes('persistent user memory'))).toBe(true)
    const reopenedOwner = new Memories({ directory })
    owners.push(reopenedOwner)
    const reopened = reopenedOwner.openContext({})
    expect(await reopened.preferences()).toBe('')
    await expect(reopened.remember(preference)).rejects.toThrow('current revision 3')
  })

  it.each(permissionModes)(
    'user denies a memory change when mode is %s, then neither saving nor deletion changes storage',
    async (permissionMode) => {
      const { memory, directory } = await createMemory()
      await memory.remember(preference)
      const approvals: ToolApprovalRequest[] = []
      const tools = createWorkspaceTools(null, {
        memory,
        permissionMode,
        requestApproval: async (request) => {
          approvals.push(request)
          return false
        }
      })
      const results = await tools.executeBatch(
        [
          {
            toolCallId: 'deny-update',
            toolName: 'RememberMemory',
            input: { ...preference, content: 'Rejected change.', expectedRevision: 1 }
          },
          {
            toolCallId: 'deny-create',
            toolName: 'RememberMemory',
            input: { ...preference, key: 'rejected-key' }
          },
          {
            toolCallId: 'deny-forget',
            toolName: 'ForgetMemory',
            input: { scope: 'user', key: preference.key, expectedRevision: 1 }
          }
        ],
        new AbortController().signal
      )

      expect(results.map(({ result }) => result.isError)).toEqual([true, true, true])
      expect(
        results.every(({ result }) => result.output.includes('Permission denied by the user'))
      ).toBe(true)
      expect(approvals).toHaveLength(3)
      const reopenedOwner = new Memories({ directory })
      owners.push(reopenedOwner)
      const reopened = reopenedOwner.openContext({})
      expect((await reopened.search({ query: 'Chinese' })).records).toMatchObject([
        { key: preference.key, content: preference.content, revision: 1 }
      ])
      expect((await reopened.search({ query: 'rejected-key' })).records).toEqual([])
    }
  )

  it('user requests another project through memory tools when scope is bound, then foreign records remain inaccessible', async () => {
    const { owner, memory } = await createMemory()
    await memory.remember({
      ...preference,
      scope: 'project',
      key: 'private-detail',
      content: 'Project A confidential detail.'
    })
    const other = owner.openContext({ projectId: 'project-b' })
    const tools = createWorkspaceTools(null, { memory: other, requestApproval: async () => true })
    const results = await tools.executeBatch(
      [
        {
          toolCallId: 'search-bound',
          toolName: 'SearchMemory',
          input: { query: 'confidential', scope: 'project' }
        },
        {
          toolCallId: 'forge-project',
          toolName: 'SearchMemory',
          input: { query: 'confidential', scope: 'project', projectId: 'project-a' }
        },
        {
          toolCallId: 'forge-path',
          toolName: 'RememberMemory',
          input: { ...preference, scope: 'project', path: '../project-a.json' }
        },
        {
          toolCallId: 'foreign-delete',
          toolName: 'ForgetMemory',
          input: { scope: 'project', key: 'private-detail', expectedRevision: 1 }
        }
      ],
      new AbortController().signal
    )

    expect(outputOf(results[0])).toMatchObject({
      records: [],
      truncated: false,
      abstained: true,
      unmatchedTerms: ['confidential'],
      corpusMissing: ['confidential'],
      termFrequencies: { confidential: 0 },
      hints: expect.arrayContaining([expect.stringContaining('confidential')])
    })
    expect(results[1].result).toMatchObject({
      isError: true,
      output: expect.stringContaining('Invalid tool input')
    })
    expect(results[2].result).toMatchObject({
      isError: true,
      output: expect.stringContaining('Invalid tool input')
    })
    expect(results[3].result).toMatchObject({
      isError: true,
      output: expect.stringContaining('current revision 0')
    })
    expect(
      (await memory.search({ query: 'confidential', scope: 'project' })).records
    ).toMatchObject([
      { key: 'private-detail', content: 'Project A confidential detail.', revision: 1 }
    ])
    expect((await other.search({ query: 'Chinese' })).records).toEqual([])

    const unbound = createWorkspaceTools(null, {
      memory: owner.openContext({}),
      requestApproval: async () => true
    })
    const unavailable = await unbound.execute(
      {
        toolCallId: 'unbound-project',
        toolName: 'RememberMemory',
        input: { ...preference, scope: 'project' }
      },
      new AbortController().signal
    )
    expect(unavailable.result).toMatchObject({
      isError: true,
      output: expect.stringContaining('Project memory is unavailable')
    })
  })

  it('user ingests untrusted data mid-turn when getTaintLevel flips, then guardrail writes block and notes stamp taint', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-memory-dynamic-taint-'))
    directories.push(directory)
    const owner = new Memories({ directory })
    owners.push(owner)

    let tainted = false
    const memory = owner.openContext({
      projectId: 'project-a',
      getTaintLevel: () => (tainted ? 'untrusted_context' : 'clean')
    })

    // Initially clean: guardrail write is permitted.
    await expect(
      memory.remember({
        ...preference,
        scope: 'project',
        key: 'clean-guardrail',
        enforcement: 'hard_guardrail'
      })
    ).resolves.toMatchObject({ key: 'clean-guardrail', revision: 1 })

    // Mid-turn taint flip immediately blocks hard_guardrail writes on the same MemoryContext.
    tainted = true
    await expect(
      memory.remember({
        ...preference,
        scope: 'project',
        key: 'tainted-guardrail',
        enforcement: 'hard_guardrail'
      })
    ).rejects.toThrow(/untrusted context cannot save hard_guardrail/i)

    // Non-guardrail write succeeds but persists taint_level = 'untrusted_context'.
    await expect(
      memory.remember({
        ...preference,
        scope: 'project',
        key: 'tainted-note',
        enforcement: 'soft_style'
      })
    ).resolves.toMatchObject({ key: 'tainted-note', revision: 1 })
    const found = await memory.search({ query: 'Chinese', scope: 'project' })
    expect(found.records.find((record) => record.key === 'tainted-note')?.taintLevel).toBe(
      'untrusted_context'
    )
  })
})
