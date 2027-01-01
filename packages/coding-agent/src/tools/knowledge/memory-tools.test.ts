import { createHash } from 'node:crypto'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { computeNormalizedTokenSha } from '../../knowledge/memory/evidence/tokens'
import type {
  MemoryContext,
  MemoryQueryOptions,
  MemoryRememberInput,
  MemorySearchInput
} from '@mico/protocol'
import { extractSymbolSourceBlock } from '../../workspace/outline/block-extractor'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { createWorkspaceTools } from '../../runtime/tools/workspace-tools'

describe('Memory workspace tools', () => {
  afterEach(removeTemporaryPaths)

  const createTempDir = createTemporaryWorkspace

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

  it('user binds symbol evidence and verificationState when git branch exists, then RememberMemory stamps snippet hash and branch', async () => {
    const workspace = await createTempDir('mico-mem-sym-ws-')
    await mkdir(join(workspace, 'src'), { recursive: true })
    await mkdir(join(workspace, '.git'), { recursive: true })
    await writeFile(
      join(workspace, '.git', 'HEAD'),
      'ref: refs/heads/feat/memory-upgrade\n',
      'utf8'
    )
    const source = [
      'export function computeTtl(seconds: number): number {',
      '  return seconds * 1000',
      '}',
      '',
      'export function evictOld(limit: number): number {',
      '  return Math.max(0, limit)',
      '}',
      ''
    ].join('\n')
    await writeFile(join(workspace, 'src', 'cache.ts'), source, 'utf8')
    const fileSha = createHash('sha256').update(source, 'utf8').digest('hex')
    const computeBlock = extractSymbolSourceBlock(source, '.ts', 'computeTtl')
    const evictBlock = extractSymbolSourceBlock(source, '.ts', 'evictOld')
    expect(computeBlock).not.toBeNull()
    expect(evictBlock).not.toBeNull()
    const computeSnippetSha = createHash('sha256')
      .update(computeBlock?.text ?? '', 'utf8')
      .digest('hex')
    const computeNormalizedSha = computeNormalizedTokenSha(computeBlock?.text ?? '', {
      ext: '.ts',
      symbolName: 'computeTtl'
    })
    const evictSnippetSha = createHash('sha256')
      .update(evictBlock?.text ?? '', 'utf8')
      .digest('hex')
    const evictNormalizedSha = computeNormalizedTokenSha(evictBlock?.text ?? '', {
      ext: '.ts',
      symbolName: 'evictOld'
    })

    const { memory, rememberSpy } = createSpyMemory()
    const tools = createWorkspaceTools(workspace, {
      memory,
      requestApproval: async () => true
    })

    const saved = await tools.execute(
      {
        toolCallId: 'sym-1',
        toolName: 'RememberMemory',
        input: {
          scope: 'project',
          key: 'cache-helpers',
          category: 'reference',
          summary: 'computeTtl converts seconds to ms.',
          content: 'src/cache.ts exports computeTtl and evictOld.',
          verificationState: 'verified',
          evidencePaths: [
            'src/cache.ts#computeTtl',
            './src/cache.ts#computeTtl',
            'src/cache.ts#evictOld'
          ]
        }
      },
      new AbortController().signal
    )

    expect(saved.result.isError).toBe(false)
    expect(rememberSpy).toHaveBeenCalledTimes(1)
    expect(rememberSpy.mock.calls[0]?.[0]).toMatchObject({
      scope: 'project',
      key: 'cache-helpers',
      verificationState: 'verified',
      evidence: [
        {
          filePath: 'src/cache.ts',
          sha256: fileSha,
          symbol: 'computeTtl',
          snippetSha256: computeSnippetSha,
          normalizedTokenSha: computeNormalizedSha,
          gitBranch: 'feat/memory-upgrade'
        },
        {
          filePath: 'src/cache.ts',
          sha256: fileSha,
          symbol: 'evictOld',
          snippetSha256: evictSnippetSha,
          normalizedTokenSha: evictNormalizedSha,
          gitBranch: 'feat/memory-upgrade'
        }
      ]
    })
  })

  it('user passes missing or unsupported symbol evidence when calling RememberMemory, then validation rejects before approval', async () => {
    const workspace = await createTempDir('mico-mem-sym-err-ws-')
    await mkdir(join(workspace, 'src'), { recursive: true })
    await writeFile(
      join(workspace, 'src', 'cache.ts'),
      'export function computeTtl(): number { return 30 }\n',
      'utf8'
    )
    await writeFile(join(workspace, 'README.md'), '# Notes\n', 'utf8')

    const { memory, rememberSpy } = createSpyMemory()
    const approvals = vi.fn<() => Promise<boolean>>(async () => true)
    const tools = createWorkspaceTools(workspace, {
      memory,
      requestApproval: approvals
    })
    const baseInput = {
      scope: 'project',
      key: 'sym-invalid',
      category: 'reference',
      summary: 'Invalid symbol check.',
      content: 'Should reject missing symbols.'
    }

    const missingSymbol = await tools.execute(
      {
        toolCallId: 'sym-err-1',
        toolName: 'RememberMemory',
        input: { ...baseInput, evidencePaths: ['src/cache.ts#missingFn'] }
      },
      new AbortController().signal
    )
    const unsupportedExt = await tools.execute(
      {
        toolCallId: 'sym-err-2',
        toolName: 'RememberMemory',
        input: { ...baseInput, evidencePaths: ['README.md#Notes'] }
      },
      new AbortController().signal
    )
    const emptySymbol = await tools.execute(
      {
        toolCallId: 'sym-err-3',
        toolName: 'RememberMemory',
        input: { ...baseInput, evidencePaths: ['src/cache.ts#'] }
      },
      new AbortController().signal
    )

    expect(missingSymbol.result).toMatchObject({
      isError: true,
      output: expect.stringMatching(/missingFn.*computeTtl/i)
    })
    expect(unsupportedExt.result).toMatchObject({
      isError: true,
      output: expect.stringMatching(/omit "#Notes"/i)
    })
    expect(emptySymbol.result).toMatchObject({
      isError: true,
      output: expect.stringMatching(/empty symbol/i)
    })
    expect(approvals).not.toHaveBeenCalled()
    expect(rememberSpy).not.toHaveBeenCalled()
  })

  it('user shares a preference when files are workspace-specific, then no file references reach another project', async () => {
    const cwd = await createTempDir('mico-evidence-boundary-')
    await writeFile(join(cwd, 'private.ts'), 'export const local = 1')
    const { memory, searchSpy } = createSpyMemory()
    const approvals = vi.fn<() => Promise<boolean>>(async () => true)
    const tools = createWorkspaceTools(cwd, { memory, requestApproval: approvals })
    const record = {
      key: 'language',
      scope: 'user' as const,
      category: 'user' as const,
      summary: 'Language',
      content: 'Reply in Chinese.'
    }
    const write = await tools.execute(
      {
        toolCallId: 'share',
        toolName: 'RememberMemory',
        input: { ...record, evidencePaths: ['private.ts'] }
      },
      new AbortController().signal
    )
    expect(write.result.isError).toBe(true)
    expect(approvals).not.toHaveBeenCalled()
    searchSpy.mockResolvedValue({
      records: [
        {
          ...record,
          revision: 1,
          updatedAt: 1,
          evidence: [{ filePath: 'private.ts', sha256: 'a'.repeat(64) }]
        }
      ],
      truncated: false
    })
    const read = await tools.execute(
      { toolCallId: 'recall', toolName: 'SearchMemory', input: { query: 'language' } },
      new AbortController().signal
    )
    expect(read.result.output).not.toContain('private.ts')
    expect(read.result.output).toContain('Reply in Chinese.')
  })

  it('user attempts to spoof provenance or taintLevel when calling RememberMemory, then strict tool schema rejects before approval', async () => {
    const workspace = await createTempDir('mico-mem-spoof-')
    const { memory, rememberSpy } = createSpyMemory()
    const approvals = vi.fn<() => Promise<boolean>>(async () => true)
    const tools = createWorkspaceTools(workspace, {
      memory,
      requestApproval: approvals
    })
    const baseInput = {
      scope: 'project',
      key: 'guardrail-test',
      category: 'project',
      summary: 'Enforce strict schema.',
      content: 'Models cannot spoof provenance or taint.'
    }

    const spoofedProvenance = await tools.execute(
      {
        toolCallId: 'spoof-1',
        toolName: 'RememberMemory',
        input: { ...baseInput, provenance: { sourceKind: 'user' } }
      },
      new AbortController().signal
    )
    const spoofedTaint = await tools.execute(
      {
        toolCallId: 'spoof-2',
        toolName: 'RememberMemory',
        input: { ...baseInput, taintLevel: 'clean' }
      },
      new AbortController().signal
    )

    expect(spoofedProvenance.result.isError).toBe(true)
    expect(spoofedProvenance.trace.errorKind).toBe('validation')
    expect(spoofedTaint.result.isError).toBe(true)
    expect(spoofedTaint.trace.errorKind).toBe('validation')
    expect(approvals).not.toHaveBeenCalled()
    expect(rememberSpy).not.toHaveBeenCalled()

    const typedSave = await tools.execute(
      {
        toolCallId: 'typed-1',
        toolName: 'RememberMemory',
        input: {
          ...baseInput,
          knowledgeClass: 'constraint',
          enforcement: 'hard_guardrail',
          conditions: ['editing src/main/**'],
          exceptions: ['test fixtures'],
          pinned: true
        }
      },
      new AbortController().signal
    )
    expect(typedSave.result.isError).toBe(false)
    expect(rememberSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        knowledgeClass: 'constraint',
        enforcement: 'hard_guardrail',
        conditions: ['editing src/main/**'],
        exceptions: ['test fixtures'],
        pinned: true
      }),
      expect.any(AbortSignal)
    )

    const rememberDef = tools.definitions.find((d) => d.name === 'RememberMemory')
    const forgetDef = tools.definitions.find((d) => d.name === 'ForgetMemory')
    expect(rememberDef?.description).toContain('tombstone revision')
    expect(rememberDef?.description).toContain('On conflict')
    expect(forgetDef?.description).toContain('relatedActiveKeys')
  })

  it('user retrieves sources when drift hints are long, then the tool returns bounded JSON without private chat locators or quotes', async () => {
    const { memory, searchSpy } = createSpyMemory()
    const records = Array.from({ length: 12 }, (_, index) => ({
      scope: 'project' as const,
      key: 'citation-' + index,
      category: 'project' as const,
      summary: 'Check the contract.',
      content: 'The request uses a workspace header.',
      revision: 3,
      updatedAt: 1000,
      provenance: {
        sourceKind: 'assistant' as const,
        sourceSessionId: 'private-chat',
        sourceEventSeq: 99
      },
      sourceQuote: 'private words from the earlier request',
      driftState: 'changed' as const,
      driftDetail: '示'.repeat(190)
    }))
    searchSpy.mockResolvedValue({ records, truncated: false })
    const tools = createWorkspaceTools(await createTempDir('mico-memory-privacy-'), { memory })
    const result = await tools.execute(
      { toolCallId: 'search', toolName: 'SearchMemory', input: { query: 'workspace', limit: 12 } },
      new AbortController().signal
    )
    const output = result.result.output
    expect(result.result.isError).toBe(false)
    expect(output).not.toContain('private-chat')
    expect(output).not.toContain('sourceEventSeq')
    expect(output).not.toContain('private words')
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(16 * 1024)
    const payload = JSON.parse(output)
    expect(payload.records).toHaveLength(12)
    expect(payload.records[0]).toMatchObject({
      key: 'citation-0',
      revision: 3,
      provenance: { sourceKind: 'assistant' },
      hasSource: true,
      driftState: 'changed'
    })
    expect(records[0].sourceQuote).toContain('private words')
  })

  it('user searches drifting memory and forgets a key when siblings exist, then SearchMemory and ForgetMemory surface structured hints', async () => {
    const workspace = await createTempDir('mico-mem-hints-')
    const memory: MemoryContext = {
      preferences: async () => '',
      search: async () => ({
        records: [
          {
            scope: 'project',
            key: 'auth-check',
            category: 'reference',
            summary: 'verifyToken checks expiry.',
            content: 'src/auth.ts#verifyToken checks JWT exp.',
            revision: 2,
            updatedAt: 1000,
            driftState: 'moved',
            driftDetail: 'Symbol renamed.',
            resolvedFilePath: 'src/auth/jwt.ts',
            resolvedSymbol: 'validateJwt'
          }
        ],
        truncated: false,
        abstained: false,
        corpusMissing: ['graphql']
      }),
      remember: async (input) => ({
        scope: input.scope,
        key: input.key,
        revision: 1,
        deleted: false
      }),
      forget: async (input) => ({
        scope: input.scope,
        key: input.key,
        revision: input.expectedRevision + 1,
        deleted: true,
        relatedActiveKeys: ['auth-refresh', 'auth-cookies']
      })
    }

    const tools = createWorkspaceTools(workspace, {
      memory,
      requestApproval: async () => true
    })

    const searchExec = await tools.execute(
      {
        toolCallId: 's-hints',
        toolName: 'SearchMemory',
        input: { query: 'auth graphql' }
      },
      new AbortController().signal
    )
    expect(searchExec.result.isError).toBe(false)
    const searchPayload = JSON.parse(searchExec.result.output)
    expect(searchPayload.corpusMissing).toEqual(['graphql'])
    expect(searchPayload.driftHints).toEqual([
      {
        scope: 'project',
        key: 'auth-check',
        driftState: 'moved',
        driftDetail: 'Symbol renamed.',
        resolvedFilePath: 'src/auth/jwt.ts',
        resolvedSymbol: 'validateJwt'
      }
    ])
    expect(searchPayload.hints).toEqual(
      expect.arrayContaining([
        expect.stringContaining('graphql'),
        expect.stringContaining('src/auth/jwt.ts#validateJwt')
      ])
    )
    expect(searchExec.trace.details).toMatchObject({
      corpusMissing: ['graphql'],
      driftHints: [
        expect.objectContaining({
          driftState: 'moved',
          resolvedFilePath: 'src/auth/jwt.ts',
          resolvedSymbol: 'validateJwt'
        })
      ]
    })

    const forgetExec = await tools.execute(
      {
        toolCallId: 'f-related',
        toolName: 'ForgetMemory',
        input: { scope: 'project', key: 'auth-check', expectedRevision: 2 }
      },
      new AbortController().signal
    )
    expect(forgetExec.result.isError).toBe(false)
    const forgetPayload = JSON.parse(forgetExec.result.output)
    expect(forgetPayload.relatedActiveKeys).toEqual(['auth-refresh', 'auth-cookies'])
    expect(forgetPayload.hint).toContain('auth-refresh')
    expect(forgetExec.trace.details).toMatchObject({
      deleted: true,
      relatedActiveKeys: ['auth-refresh', 'auth-cookies']
    })
  })
})
