import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MemoryRecord } from '@mico/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { extractSymbolSourceBlock } from '../../../workspace/outline'
import {
  applyDriftMetadataOnly,
  applyEvidenceVerification,
  applyStaleAnnotation,
  buildBannerMap,
  enrichEvidenceMetadata,
  normalizeLookupFilePath,
  normalizePosixEvidencePath,
  resolveEvidenceFiles,
  verifyMemoryEvidence
} from './index'
import { computeNormalizedTokenSha } from './tokens'

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function makeProjectRecord(
  key: string,
  evidence: NonNullable<MemoryRecord['evidence']>,
  sourceQuote?: string
): MemoryRecord {
  const record: MemoryRecord = {
    scope: 'project',
    projectId: 'proj-a',
    key,
    category: 'reference',
    summary: `Summary for ${key}.`,
    content: `Content for ${key}.`,
    revision: 1,
    updatedAt: 100,
    evidence
  }
  if (sourceQuote) record.sourceQuote = sourceQuote
  return record
}

describe('Evidence 6-state verification and resolution', () => {
  const directories: string[] = []

  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
    )
  })

  it('user reformats code and edits comments when normalizedTokenSha is stored, then evidence remains fresh', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mico-evidence-norm-'))
    directories.push(workspace)
    await mkdir(join(workspace, 'src'), { recursive: true })
    const file = join(workspace, 'src', 'auth.ts')

    const original = [
      'export function validateToken(token: string): boolean {',
      '  return token.startsWith("tok_") && token.length > 8',
      '}',
      ''
    ].join('\n')
    await writeFile(file, original, 'utf8')
    const block = extractSymbolSourceBlock(original, '.ts', 'validateToken')
    expect(block).not.toBeNull()
    const normSha = computeNormalizedTokenSha(block?.text ?? '', {
      ext: '.ts',
      symbolName: 'validateToken'
    })

    const record = makeProjectRecord('token-check', [
      {
        filePath: 'src/auth.ts',
        sha256: sha256(original),
        symbol: 'validateToken',
        snippetSha256: sha256(block?.text ?? ''),
        normalizedTokenSha: normSha
      }
    ])

    const reformattedSameTokens = [
      '/* Added block documentation */',
      'export function validateToken(',
      '  token: string',
      '): boolean {',
      '  // Inline explanation comment',
      '  return token.startsWith("tok_") &&',
      '    token.length > 8',
      '}',
      ''
    ].join('\n')
    await writeFile(file, reformattedSameTokens, 'utf8')

    const freshMap = await verifyMemoryEvidence([record], workspace)
    expect(freshMap.get('project/token-check')).toEqual({ driftState: 'fresh' })
    expect(applyEvidenceVerification(record, freshMap).summary).toBe('Summary for token-check.')
  })

  it('user renames a bound symbol in the same file when body is preserved, then driftState is moved with resolvedSymbol', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mico-evidence-moved-'))
    directories.push(workspace)
    await mkdir(join(workspace, 'src'), { recursive: true })
    const file = join(workspace, 'src', 'auth.ts')

    const original = [
      'export function validateToken(token: string): boolean {',
      '  return token.startsWith("tok_") && token.length > 8',
      '}',
      ''
    ].join('\n')
    await writeFile(file, original, 'utf8')
    const block = extractSymbolSourceBlock(original, '.ts', 'validateToken')
    const normSha = computeNormalizedTokenSha(block?.text ?? '', {
      ext: '.ts',
      symbolName: 'validateToken'
    })
    const record = makeProjectRecord('token-moved', [
      {
        filePath: 'src/auth.ts',
        sha256: sha256(original),
        symbol: 'validateToken',
        snippetSha256: sha256(block?.text ?? ''),
        normalizedTokenSha: normSha
      }
    ])

    // Rename validateToken -> verifyBearerToken with identical body + extra comment.
    const renamed = [
      'export function verifyBearerToken(token: string): boolean {',
      '  // Renamed during refactor',
      '  return token.startsWith("tok_") && token.length > 8',
      '}',
      ''
    ].join('\n')
    await writeFile(file, renamed, 'utf8')

    const map = await verifyMemoryEvidence([record], workspace)
    const outcome = map.get('project/token-moved')
    expect(outcome).toMatchObject({
      driftState: 'moved',
      resolvedFilePath: 'src/auth.ts',
      resolvedSymbol: 'verifyBearerToken'
    })
    const applied = applyEvidenceVerification(record, map)
    expect(applied.driftState).toBe('moved')
    expect(applied.resolvedFilePath).toBe('src/auth.ts')
    expect(applied.resolvedSymbol).toBe('verifyBearerToken')
    expect(applied.summary).toContain(
      '(code moved: src/auth.ts#validateToken -> src/auth.ts#verifyBearerToken)'
    )
    const metadataOnly = applyDriftMetadataOnly(record, map)
    expect(metadataOnly.summary).toBe('Summary for token-moved.')
    expect(metadataOnly.resolvedSymbol).toBe('verifyBearerToken')
    const banners = buildBannerMap(map)
    expect(applyStaleAnnotation(record, banners).summary).toBe(applied.summary)
  })

  it('user quotes different code when a symbol disappears, then it stays missing', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mico-evidence-quote-'))
    directories.push(workspace)
    const file = join(workspace, 'auth.ts')
    await writeFile(file, 'export function checkToken() { return true }\n')
    const evidence = await resolveEvidenceFiles(
      workspace,
      ['auth.ts#checkToken'],
      new AbortController().signal,
      true
    )
    const record = makeProjectRecord(
      'auth-check',
      evidence,
      'export function checkToken() { return false }'
    )
    await writeFile(file, 'export function unrelatedCheck() { return false }\n')

    const results = await verifyMemoryEvidence([record], workspace)
    expect(results.get('project/auth-check')?.driftState).toBe('missing')
  })

  it('user duplicates a renamed symbol when original name disappears, then driftState is unresolved', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mico-evidence-ambig-'))
    directories.push(workspace)
    await mkdir(join(workspace, 'src'), { recursive: true })
    const file = join(workspace, 'src', 'auth.ts')

    const original = [
      'export function validateToken(token: string): boolean {',
      '  return token.startsWith("tok_")',
      '}',
      ''
    ].join('\n')
    const block = extractSymbolSourceBlock(original, '.ts', 'validateToken')
    const normSha = computeNormalizedTokenSha(block?.text ?? '', {
      ext: '.ts',
      symbolName: 'validateToken'
    })
    const record = makeProjectRecord('token-ambig', [
      {
        filePath: 'src/auth.ts',
        sha256: sha256(original),
        symbol: 'validateToken',
        snippetSha256: sha256(block?.text ?? ''),
        normalizedTokenSha: normSha
      }
    ])

    const duplicated = [
      'export function verifyTokenA(token: string): boolean {',
      '  return token.startsWith("tok_")',
      '}',
      'export function verifyTokenB(token: string): boolean {',
      '  return token.startsWith("tok_")',
      '}',
      ''
    ].join('\n')
    await writeFile(file, duplicated, 'utf8')

    const map = await verifyMemoryEvidence([record], workspace)
    expect(map.get('project/token-ambig')).toMatchObject({
      driftState: 'unresolved',
      driftDetail: expect.stringContaining('verifyTokenA, verifyTokenB')
    })
    expect(applyEvidenceVerification(record, map).summary).toContain(
      '[Stale memory: symbol changed: src/auth.ts#validateToken]'
    )
  })

  it('user modifies logic, deletes files, escapes root, or omits cwd when verifying, then changed, missing, and unverified states are reported', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mico-evidence-states-'))
    const outside = await mkdtemp(join(tmpdir(), 'mico-evidence-outside-'))
    directories.push(workspace, outside)
    await mkdir(join(workspace, 'src'), { recursive: true })

    const file = join(workspace, 'src', 'auth.ts')
    const original = [
      'export function validateToken(token: string): boolean {',
      '  return token.startsWith("tok_")',
      '}',
      ''
    ].join('\n')
    await writeFile(file, original, 'utf8')
    const outsideFile = join(outside, 'secret.ts')
    await writeFile(outsideFile, 'export const secret = 1\n', 'utf8')
    await symlink(outsideFile, join(workspace, 'src', 'escape.ts'))

    const block = extractSymbolSourceBlock(original, '.ts', 'validateToken')
    const normSha = computeNormalizedTokenSha(block?.text ?? '', {
      ext: '.ts',
      symbolName: 'validateToken'
    })

    const symRecord = makeProjectRecord('sym-edit', [
      {
        filePath: 'src/auth.ts',
        sha256: sha256(original),
        symbol: 'validateToken',
        snippetSha256: sha256(block?.text ?? ''),
        normalizedTokenSha: normSha
      }
    ])
    const escapeRecord = makeProjectRecord('sym-escape', [
      { filePath: 'src/escape.ts', sha256: sha256('export const secret = 1\n') }
    ])

    // No cwd -> unverified
    const unverifiedMap = await verifyMemoryEvidence([symRecord], undefined)
    expect(unverifiedMap.get('project/sym-edit')).toEqual({ driftState: 'unverified' })

    // Logic edit -> changed
    await writeFile(
      file,
      'export function validateToken(token: string): boolean {\n  return token.startsWith("v2_")\n}\n',
      'utf8'
    )
    const changedMap = await verifyMemoryEvidence([symRecord, escapeRecord], workspace)
    expect(changedMap.get('project/sym-edit')?.driftState).toBe('changed')
    expect(changedMap.get('project/sym-escape')?.driftState).toBe('missing')

    // Remove symbol with 0 moved candidates -> missing
    await writeFile(file, 'export const other = 1\n', 'utf8')
    const missingSymMap = await verifyMemoryEvidence([symRecord], workspace)
    expect(missingSymMap.get('project/sym-edit')?.driftState).toBe('missing')

    // Delete file completely -> missing
    await rm(file)
    const missingFileMap = await verifyMemoryEvidence([symRecord], workspace)
    expect(missingFileMap.get('project/sym-edit')?.driftState).toBe('missing')
  })

  it('user saves a snippet hash when the file changes, then new code cannot validate old evidence', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mico-evidence-snippet-'))
    directories.push(workspace)
    const original = 'export function ttl() { return 30 }'
    await writeFile(join(workspace, 'cache.ts'), 'export function ttl() { return 120 }')
    const enriched = await enrichEvidenceMetadata(
      [
        {
          filePath: 'cache.ts',
          symbol: 'ttl',
          sha256: sha256(original),
          snippetSha256: sha256(original)
        }
      ],
      workspace
    )
    const record = makeProjectRecord(
      'ttl',
      enriched.map(({ evidence }) => evidence)
    )
    const results = await verifyMemoryEvidence([record], workspace)
    expect(results.get('project/ttl')?.driftState).toBe('changed')
  })

  it('user resolves and enriches symbol evidence when LRU is warm, then enrichment avoids re-reading', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mico-evidence-lru-'))
    directories.push(workspace)
    await mkdir(join(workspace, 'src'), { recursive: true })
    await mkdir(join(workspace, '.git'), { recursive: true })
    await writeFile(join(workspace, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')

    const smallFile = join(workspace, 'src', 'cache.ts')
    const smallSource = [
      'export function computeTtl(seconds: number): number {',
      '  return seconds * 1000',
      '}',
      '',
      'export const DEFAULT_TTL = 30_000',
      ''
    ].join('\n')
    await writeFile(smallFile, smallSource, 'utf8')

    const wholeFile = join(workspace, 'src', 'plain.ts')
    await writeFile(wholeFile, 'export const plain = true\n', 'utf8')

    // >256 KiB source file exceeds EvidenceSnapshotLru per-file cap (tests stat-only LRU miss path).
    const largeFile = join(workspace, 'src', 'large.ts')
    const largePadding = `// ${'x'.repeat(120)}\n`.repeat(2_300)
    const largeSource = `${largePadding}export function bigHelper(): number {\n  return 42\n}\n`
    expect(Buffer.byteLength(largeSource, 'utf8')).toBeGreaterThan(256 * 1024)
    await writeFile(largeFile, largeSource, 'utf8')

    const signal = new AbortController().signal
    const expectedSmallBlock = extractSymbolSourceBlock(smallSource, '.ts', 'computeTtl')
    expect(expectedSmallBlock).not.toBeNull()
    const expectedSmallNormSha = computeNormalizedTokenSha(expectedSmallBlock?.text ?? '', {
      ext: '.ts',
      symbolName: 'computeTtl'
    })
    const expectedLargeBlock = extractSymbolSourceBlock(largeSource, '.ts', 'bigHelper')
    expect(expectedLargeBlock).not.toBeNull()
    const expectedLargeNormSha = computeNormalizedTokenSha(expectedLargeBlock?.text ?? '', {
      ext: '.ts',
      symbolName: 'bigHelper'
    })

    // resolveEvidenceFiles computes normalizedTokenSha directly and warms the shared LRU for <=256 KiB files.
    const resolved = await resolveEvidenceFiles(
      workspace,
      ['src/cache.ts#computeTtl', 'src/plain.ts', 'src/large.ts#bigHelper'],
      signal,
      true
    )
    expect(resolved).toEqual([
      {
        filePath: 'src/cache.ts',
        sha256: sha256(smallSource),
        symbol: 'computeTtl',
        snippetSha256: sha256(expectedSmallBlock?.text ?? ''),
        normalizedTokenSha: expectedSmallNormSha,
        gitBranch: 'main'
      },
      {
        filePath: 'src/plain.ts',
        sha256: sha256('export const plain = true\n'),
        gitBranch: 'main'
      },
      {
        filePath: 'src/large.ts',
        sha256: sha256(largeSource),
        symbol: 'bigHelper',
        snippetSha256: sha256(expectedLargeBlock?.text ?? ''),
        normalizedTokenSha: expectedLargeNormSha,
        gitBranch: 'main'
      }
    ])

    // Remove read permission without altering mtimeMs or size so any readFile attempt would fail with EACCES.
    await chmod(smallFile, 0o000)
    await chmod(wholeFile, 0o000)
    await chmod(largeFile, 0o000)
    try {
      const enriched = await enrichEvidenceMetadata(resolved, workspace)
      // 1) Small symbol entry hits LRU: startLine/endLine populated with ZERO readFile!
      expect(enriched[0]).toMatchObject({
        evidence: resolved[0],
        startLine: expectedSmallBlock?.startLine,
        endLine: expectedSmallBlock?.endLine,
        size: Buffer.byteLength(smallSource, 'utf8')
      })
      expect(enriched[0]?.mtimeMs).toBeTypeOf('number')

      // 2) File-only entry uses stat-only resolution (ZERO readFile).
      expect(enriched[1]).toMatchObject({
        evidence: resolved[1],
        size: Buffer.byteLength('export const plain = true\n', 'utf8')
      })
      expect(enriched[1]?.startLine).toBeUndefined()

      // 3) >256 KiB symbol entry already carrying normalizedTokenSha misses LRU and returns stat-only metadata (ZERO readFile).
      expect(enriched[2]).toMatchObject({
        evidence: resolved[2],
        size: Buffer.byteLength(largeSource, 'utf8')
      })
      expect(enriched[2]?.startLine).toBeUndefined()
      expect(enriched[2]?.endLine).toBeUndefined()
    } finally {
      await chmod(smallFile, 0o644)
      await chmod(wholeFile, 0o644)
      await chmod(largeFile, 0o644)
    }

    // Cached locations must never add a missing code fingerprint to a saved record.
    const fileOnly = { filePath: 'src/cache.ts', sha256: sha256(smallSource), symbol: 'computeTtl' }
    const [located] = await enrichEvidenceMetadata([fileOnly], workspace)
    expect(located.evidence).toEqual(fileOnly)
    expect(located.evidence.normalizedTokenSha).toBeUndefined()
  })

  it('user normalizes lookup paths when workspace paths vary, then POSIX paths return or outside paths reject', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mico-evidence-paths-'))
    const outside = await mkdtemp(join(tmpdir(), 'mico-evidence-paths-out-'))
    directories.push(workspace, outside)
    await mkdir(join(workspace, 'src', 'auth'), { recursive: true })
    const file = join(workspace, 'src', 'auth', 'jwt.ts')
    await writeFile(file, 'export const jwt = 1\n', 'utf8')
    const outsideFile = join(outside, 'other.ts')
    await writeFile(outsideFile, 'export const other = 1\n', 'utf8')

    expect(normalizePosixEvidencePath('./src\\auth\\jwt.ts')).toBe('src/auth/jwt.ts')
    expect(normalizePosixEvidencePath('../escape.ts')).toBeNull()
    expect(normalizePosixEvidencePath('.')).toBeNull()
    expect(normalizePosixEvidencePath('   ')).toBeNull()

    expect(await normalizeLookupFilePath('./src\\auth\\jwt.ts', workspace)).toBe('src/auth/jwt.ts')
    expect(await normalizeLookupFilePath(file, workspace)).toBe('src/auth/jwt.ts')
    const canonicalFile = await realpath(file)
    expect(await normalizeLookupFilePath(canonicalFile, workspace)).toBe('src/auth/jwt.ts')
    expect(await normalizeLookupFilePath(outsideFile, workspace)).toBeNull()
    expect(await normalizeLookupFilePath(file, undefined)).toBeNull()
    expect(await normalizeLookupFilePath('../escape.ts', workspace)).toBeNull()
  })
})
