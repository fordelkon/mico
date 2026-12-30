import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractSymbolSourceBlock } from '@mico/coding-agent/knowledge'
import type { MemoryRecord } from '@mico/coding-agent/knowledge'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applyEvidenceVerification,
  computeNormalizedTokenSha,
  computeTokenJaccard,
  verifyMemoryEvidence
} from './evidence'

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

describe('Evidence 6-state verification', () => {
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

    // Add comments and reformat across multiple lines: raw SHA changes, normalized token SHA matches!
    const reformatted = [
      '/* Added block documentation */',
      'export function validateToken(',
      '  token: string',
      '): boolean {',
      '  // Inline explanation comment',
      '  return (',
      '    token.startsWith("tok_") &&',
      '    token.length > 8',
      '  )',
      '}',
      ''
    ].join('\n')
    // Without parens around return expression, exact tokens match:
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

    // Verify Jaccard detects high similarity even with minor syntax wrapper change.
    const movedJaccard = computeTokenJaccard(original, reformatted, {
      ext: '.ts',
      leftSymbol: 'validateToken',
      rightSymbol: 'validateToken'
    })
    expect(movedJaccard).toBeGreaterThan(0.85)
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
})
