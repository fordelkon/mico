import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import type {
  MemoryContext,
  MemoryQueryOptions,
  MemoryRememberInput,
  MemorySearchInput
} from '../memory/schema'
import { createWorkspaceTools } from './workspace-tools'

describe('Memory workspace tools', () => {
  const dirs: string[] = []

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function createTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }

  function createSpyMemory() {
    const rememberSpy = vi.fn<MemoryContext['remember']>(async (input: MemoryRememberInput) => ({
      scope: input.scope,
      key: input.key,
      revision: (input.expectedRevision ?? 0) + 1,
      deleted: false
    }))
    const searchSpy = vi.fn<MemoryContext['search']>(
      async (_input: MemorySearchInput, _options?: MemoryQueryOptions) => ({
        records: [],
        truncated: false
      })
    )
    const memory: MemoryContext = {
      preferences: async () => '',
      search: searchSpy,
      remember: rememberSpy,
      forget: async (input) => ({
        scope: input.scope,
        key: input.key,
        revision: input.expectedRevision + 1,
        deleted: true
      })
    }
    return { memory, rememberSpy, searchSpy }
  }

  it('user saves a project memory with evidencePaths when files live inside workspace, then SHA-256 digests are bound and SearchMemory passes cwd', async () => {
    const workspace = await createTempDir('mico-mem-ws-')
    await mkdir(join(workspace, 'src'), { recursive: true })
    const fileBody = 'export const cacheTtlMs = 30_000\n'
    await writeFile(join(workspace, 'src', 'cache.ts'), fileBody, 'utf8')
    const expectedHash = createHash('sha256').update(fileBody).digest('hex')

    const { memory, rememberSpy, searchSpy } = createSpyMemory()
    const tools = createWorkspaceTools(workspace, {
      memory,
      requestApproval: async () => true
    })

    const rememberResult = await tools.execute(
      {
        toolCallId: 'rem-1',
        toolName: 'RememberMemory',
        input: {
          scope: 'project',
          key: 'cache-ttl',
          category: 'reference',
          summary: 'Cache TTL is 30 seconds.',
          content: 'src/cache.ts sets cacheTtlMs to 30_000.',
          evidencePaths: ['src/cache.ts', './src/cache.ts']
        }
      },
      new AbortController().signal
    )

    expect(rememberResult.result.isError).toBe(false)
    expect(rememberSpy).toHaveBeenCalledTimes(1)
    expect(rememberSpy.mock.calls[0]?.[0]).toMatchObject({
      scope: 'project',
      key: 'cache-ttl',
      evidence: [{ filePath: 'src/cache.ts', sha256: expectedHash }]
    })

    const searchResult = await tools.execute(
      {
        toolCallId: 'search-1',
        toolName: 'SearchMemory',
        input: { query: 'cache' }
      },
      new AbortController().signal
    )

    expect(searchResult.result.isError).toBe(false)
    expect(searchSpy).toHaveBeenCalledWith({ query: 'cache' }, { cwd: workspace })
    expect(
      z.object({ records: z.array(z.json()) }).parse(JSON.parse(searchResult.result.output))
    ).toEqual({
      records: []
    })
  })

  it('user passes unsafe or oversized evidencePaths when calling RememberMemory, then validation rejects before approval', async () => {
    const workspace = await createTempDir('mico-mem-safe-ws-')
    const outside = await createTempDir('mico-mem-outside-')
    const outsideFile = join(outside, 'secret.txt')
    await writeFile(outsideFile, 'outside secret', 'utf8')
    await symlink(outsideFile, join(workspace, 'escape-link.txt'))
    await writeFile(join(workspace, 'huge.bin'), Buffer.alloc(1024 * 1024 + 1, 0x61))

    const { memory, rememberSpy } = createSpyMemory()
    const approvals = vi.fn<() => Promise<boolean>>(async () => true)
    const tools = createWorkspaceTools(workspace, {
      memory,
      requestApproval: approvals
    })
    const baseInput = {
      scope: 'project',
      key: 'unsafe-evidence',
      category: 'reference',
      summary: 'Unsafe path test.',
      content: 'Should not bind outside or oversized files.'
    }

    const traversal = await tools.execute(
      {
        toolCallId: 'bad-1',
        toolName: 'RememberMemory',
        input: { ...baseInput, evidencePaths: ['../outside.txt'] }
      },
      new AbortController().signal
    )
    const symlinkEscape = await tools.execute(
      {
        toolCallId: 'bad-2',
        toolName: 'RememberMemory',
        input: { ...baseInput, evidencePaths: ['escape-link.txt'] }
      },
      new AbortController().signal
    )
    const oversized = await tools.execute(
      {
        toolCallId: 'bad-3',
        toolName: 'RememberMemory',
        input: { ...baseInput, evidencePaths: ['huge.bin'] }
      },
      new AbortController().signal
    )

    expect(traversal.result).toMatchObject({
      isError: true,
      output: expect.stringMatching(/workspace/i)
    })
    expect(symlinkEscape.result).toMatchObject({
      isError: true,
      output: expect.stringMatching(/workspace/i)
    })
    expect(oversized.result).toMatchObject({
      isError: true,
      output: expect.stringMatching(/1 MiB/i)
    })
    expect(approvals).not.toHaveBeenCalled()
    expect(rememberSpy).not.toHaveBeenCalled()

    const noWorkspaceTools = createWorkspaceTools(null, {
      memory,
      requestApproval: approvals
    })
    const missingWorkspace = await noWorkspaceTools.execute(
      {
        toolCallId: 'bad-4',
        toolName: 'RememberMemory',
        input: { ...baseInput, evidencePaths: ['README.md'] }
      },
      new AbortController().signal
    )
    expect(missingWorkspace.result).toMatchObject({
      isError: true,
      output: expect.stringMatching(/workspace/i)
    })
  })
})
