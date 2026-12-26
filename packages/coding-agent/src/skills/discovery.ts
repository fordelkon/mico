import { createHash } from 'node:crypto'
import { readdir, realpath, stat } from 'node:fs/promises'
import { basename, join, relative, resolve, sep } from 'node:path'
import type { SkillSource, SkillTrustFinding, SkillTrustGrade } from '@mico/protocol'
import {
  buildSkillMetadata,
  lookupStatGateCache,
  recordStatGateMiss,
  setStatGateEntry,
  type CachedSkillParse
} from './cache'
import { parseSkillDocument } from './document'
import {
  assertContained,
  assertOutputSize,
  MAX_SKILL_DOCUMENT_BYTES,
  readSkillFileWithStat
} from './files'
import { lintSkillDocument } from './lint'
import { SKILL_ROOTS } from './roots'
import { gradeSkillTrust } from './trust'
import type {
  DiscoveryDiagnostic,
  RegisteredSkill,
  SkillMetadata,
  SkillSnapshotOptions
} from './types'

const MAX_SKILL_TRUST_FINDINGS = 32
const MAX_CONCURRENT_ROOTS = 4
const MAX_CONCURRENT_PROBES_PER_ROOT = 16

const TRUST_SEVERITY_TO_GRADE = {
  caution: 'CAUTION',
  unsafe: 'UNSAFE',
  reject: 'REJECT'
} as const satisfies Record<'caution' | 'unsafe' | 'reject', SkillTrustGrade>

interface SkillRoot {
  readonly source: SkillSource
  readonly path: string
  readonly owner: string
}

interface RootDiscovery {
  readonly skills: readonly RegisteredSkill[]
  readonly diagnostics: readonly DiscoveryDiagnostic[]
}

type EntryDiscovery =
  | {
      readonly kind: 'skill'
      readonly skill: RegisteredSkill
      readonly diagnostics: readonly DiscoveryDiagnostic[]
    }
  | { readonly kind: 'missing'; readonly canonicalDirectory?: string }
  | { readonly kind: 'rejected'; readonly diagnostics: readonly DiscoveryDiagnostic[] }

function isMissing(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
}

function formatSkillHeader(
  metadata: Pick<SkillMetadata, 'id' | 'name' | 'baseDirectory'>,
  resource: string
): string {
  return `Skill: ${metadata.name}\nSkill ID: ${metadata.id}\nBase directory: ${metadata.baseDirectory}\nResource: ${resource}\n\n`
}

function formatSkill(
  skill: RegisteredSkill,
  resource: string,
  body: string,
  maxBytes: number
): string {
  return assertOutputSize(`${formatSkillHeader(skill.metadata, resource)}${body}`, maxBytes)
}

// Bound open files while preserving the input order used to resolve shadowing.
async function mapDiscovery<T, R>(
  items: readonly T[],
  concurrency: number,
  probe: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = []
  const pending = items.entries()
  await Promise.all(
    Array.from({ length: Math.min(items.length, concurrency) }, async () => {
      for (const [index, item] of pending) results[index] = await probe(item, index)
    })
  )
  return results
}

// Hidden catalogs such as .curated and .system are intentional skill sources.
function isExcludedDirectory(name: string): boolean {
  return /^(?:node_modules|\.git)$/i.test(name)
}

async function listSkillCandidates(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true })
  return entries
    .filter(
      (entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !isExcludedDirectory(entry.name)
    )
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'))
}

async function parseAndCacheEntry(
  root: SkillRoot,
  baseDirectory: string,
  path: string,
  canonicalDocument: string,
  folderName: string,
  options: SkillSnapshotOptions
): Promise<{ readonly entry: CachedSkillParse; readonly documentText?: string }> {
  const lazyBody = options.lazyBody === true
  recordStatGateMiss()
  const { text, identity } = await readSkillFileWithStat(
    baseDirectory,
    path,
    MAX_SKILL_DOCUMENT_BYTES,
    canonicalDocument
  )
  const parsed = parseSkillDocument(text, folderName)
  const trust = gradeSkillTrust(text)
  const lintWarnings = lintSkillDocument(parsed, { folderName })
  const contentHash = createHash('sha256').update(text, 'utf8').digest('hex')
  const headerBytes = Buffer.byteLength(
    formatSkillHeader(
      { id: `${root.source}:${parsed.name}`, name: parsed.name, baseDirectory },
      'SKILL.md'
    ),
    'utf8'
  )
  const fullBytes = headerBytes + Buffer.byteLength(text, 'utf8')
  if (fullBytes > MAX_SKILL_DOCUMENT_BYTES) {
    throw new Error(
      `Skill text exceeds the ${Math.ceil(MAX_SKILL_DOCUMENT_BYTES / 1024)} KiB output limit.`
    )
  }
  const trustFindings: readonly SkillTrustFinding[] = Object.freeze(
    trust.findings.slice(0, MAX_SKILL_TRUST_FINDINGS).map((finding) =>
      Object.freeze({
        rule: finding.rule.slice(0, 64),
        severity: TRUST_SEVERITY_TO_GRADE[finding.severity],
        message: finding.message.slice(0, 512)
      })
    )
  )
  const trustRejectMessages =
    trust.grade === 'REJECT'
      ? trust.findings
          .filter((finding) => finding.severity === 'reject')
          .map((finding) => `${finding.rule}: ${finding.message}`)
      : []
  const pinnedDocument = lazyBody ? undefined : text
  const pinnedDocumentBytes =
    pinnedDocument !== undefined ? Buffer.byteLength(pinnedDocument, 'utf8') : 0

  let entry: CachedSkillParse = {
    folderName,
    identity,
    contentHash,
    name: parsed.name,
    description: parsed.description,
    disableModelInvocation: parsed.disableModelInvocation || trust.grade === 'REJECT',
    userInvocable: parsed.userInvocable,
    trustGrade: trust.grade,
    trustFindings,
    trustRejectMessages,
    lintWarnings,
    parserWarnings: parsed.warnings,
    bodyOffset: parsed.bodyOffset,
    bodyLines: parsed.bodyLines,
    formattedFullDocumentBytes: fullBytes,
    pinnedDocument,
    pinnedDocumentBytes
  }
  if (parsed.whenToUse !== undefined) entry = { ...entry, whenToUse: parsed.whenToUse }
  if (parsed.whenNotToUse !== undefined) entry = { ...entry, whenNotToUse: parsed.whenNotToUse }
  if (parsed.excludes !== undefined) entry = { ...entry, excludes: parsed.excludes }
  if (parsed.domain !== undefined) entry = { ...entry, domain: parsed.domain }
  if (parsed.tags !== undefined) entry = { ...entry, tags: parsed.tags }

  if (!options.bypassCache) {
    setStatGateEntry(canonicalDocument, entry)
  }
  return { entry, documentText: pinnedDocument }
}

async function discoverEntry(
  root: SkillRoot,
  canonicalRoot: string,
  directory: string,
  options: SkillSnapshotOptions
): Promise<EntryDiscovery> {
  const lexicalDirectory = join(root.path, directory)
  const path = join(lexicalDirectory, 'SKILL.md')
  let canonicalDocument: string | undefined
  let canonicalDirectory: string | undefined
  let hasValidatedRootContainment = false
  try {
    // Identity is only used to reconcile rejected aliases after another root validates the skill.
    canonicalDirectory = await realpath(lexicalDirectory)
    // A visible alias must not reintroduce a dependency or Git metadata directory.
    if (relative(canonicalRoot, canonicalDirectory).split(sep).some(isExcludedDirectory)) {
      return { kind: 'missing' }
    }
    canonicalDocument = await realpath(path)
    assertContained(canonicalRoot, canonicalDirectory)
    hasValidatedRootContainment = true
    assertContained(canonicalDirectory, canonicalDocument)
    if (relative(canonicalDirectory, canonicalDocument).split(sep).some(isExcludedDirectory)) {
      return { kind: 'missing' }
    }
    const baseDirectory = canonicalDirectory
    const folderName = basename(lexicalDirectory)
    const lazyBody = options.lazyBody === true

    const cachedEntry = options.bypassCache
      ? undefined
      : await lookupStatGateCache(canonicalDocument, folderName, path, lazyBody)

    let entry: CachedSkillParse
    let documentText: string | undefined
    if (cachedEntry) {
      entry = cachedEntry
      documentText = lazyBody ? undefined : cachedEntry.pinnedDocument
      // Validate formatted output ceiling with this root's ID & baseDirectory.
      const headerBytes = Buffer.byteLength(
        formatSkillHeader(
          { id: `${root.source}:${entry.name}`, name: entry.name, baseDirectory },
          'SKILL.md'
        ),
        'utf8'
      )
      if (headerBytes + Number(entry.identity.size) > MAX_SKILL_DOCUMENT_BYTES) {
        throw new Error(
          `Skill text exceeds the ${Math.ceil(MAX_SKILL_DOCUMENT_BYTES / 1024)} KiB output limit.`
        )
      }
    } else {
      const fresh = await parseAndCacheEntry(
        root,
        baseDirectory,
        path,
        canonicalDocument,
        folderName,
        options
      )
      entry = fresh.entry
      documentText = fresh.documentText
    }

    const metadata = buildSkillMetadata(root.source, baseDirectory, canonicalDocument, entry)
    const skill: RegisteredSkill =
      documentText !== undefined
        ? {
            canonicalDocument,
            metadata,
            lexicalDirectory,
            bodyOffset: entry.bodyOffset,
            contentHash: entry.contentHash,
            statIdentity: entry.identity,
            document: documentText
          }
        : {
            canonicalDocument,
            metadata,
            lexicalDirectory,
            bodyOffset: entry.bodyOffset,
            contentHash: entry.contentHash,
            statIdentity: entry.identity
          }

    const entryDiagnostics: DiscoveryDiagnostic[] = entry.parserWarnings.map((message) => ({
      source: root.source,
      path,
      message
    }))
    if (entry.trustGrade === 'REJECT') {
      entryDiagnostics.push({
        source: root.source,
        path,
        message: `Skill "${entry.name}" was graded REJECT (${entry.trustRejectMessages.join('; ')}) and model invocation was automatically disabled.`
      })
    }

    return { kind: 'skill', skill, diagnostics: entryDiagnostics }
  } catch (error) {
    if (error instanceof Error && isMissing(error)) {
      return { kind: 'missing', canonicalDirectory }
    }
    return {
      kind: 'rejected',
      diagnostics: [
        {
          source: root.source,
          path,
          message: error instanceof Error ? error.message : 'Unknown filesystem error',
          rejectedCanonicalDocument: hasValidatedRootContainment ? undefined : canonicalDocument
        }
      ]
    }
  }
}

async function discoverRoot(
  root: SkillRoot,
  options: SkillSnapshotOptions
): Promise<RootDiscovery> {
  try {
    const canonicalOwner = await realpath(root.owner)
    const canonicalRoot = await realpath(root.path)
    assertContained(canonicalOwner, canonicalRoot)
    const rootIdentity = await stat(canonicalRoot, { bigint: true })
    const ownerIdentity = await stat(canonicalOwner, { bigint: true })
    const candidates = await listSkillCandidates(root.path)
    const probe = (name: string) => discoverEntry(root, canonicalRoot, name, options)
    const results = await mapDiscovery(candidates, MAX_CONCURRENT_PROBES_PER_ROOT, probe)
    // Catalog layouts nest one extra level under directories without their own
    // SKILL.md. Every descent is gated by canonical containment, so external
    // aliases are skipped instead of being read or enumerated.
    const groups = await mapDiscovery(
      results,
      MAX_CONCURRENT_PROBES_PER_ROOT,
      async (result, index) => {
        if (result.kind !== 'missing' || !result.canonicalDirectory) return []
        try {
          assertContained(canonicalRoot, result.canonicalDirectory)
          const children = await listSkillCandidates(result.canonicalDirectory)
          return children.map((child) => join(candidates[index]!, child))
        } catch {
          return []
        }
      }
    )
    const nested = await mapDiscovery(groups.flat(), MAX_CONCURRENT_PROBES_PER_ROOT, probe)
    const discoveries = [...results, ...nested]
    const currentRoot = await stat(canonicalRoot, { bigint: true })
    const currentOwner = await stat(canonicalOwner, { bigint: true })
    if (
      (await realpath(root.path)) !== canonicalRoot ||
      (await realpath(root.owner)) !== canonicalOwner ||
      rootIdentity.dev !== currentRoot.dev ||
      rootIdentity.ino !== currentRoot.ino ||
      ownerIdentity.dev !== currentOwner.dev ||
      ownerIdentity.ino !== currentOwner.ino
    )
      throw new Error('Skill root changed while discovering. Retry in a new turn.')
    return {
      skills: discoveries.flatMap((result) => (result.kind === 'skill' ? [result.skill] : [])),
      diagnostics: discoveries.flatMap((result) =>
        result.kind === 'skill' || result.kind === 'rejected' ? result.diagnostics : []
      )
    }
  } catch (error) {
    return {
      skills: [],
      diagnostics:
        error instanceof Error && isMissing(error)
          ? []
          : [
              {
                source: root.source,
                path: root.path,
                message: error instanceof Error ? error.message : 'Unknown filesystem error'
              }
            ]
    }
  }
}

async function discoverSkillRoots(
  cwd: string,
  userHome: string,
  options: SkillSnapshotOptions
): Promise<readonly RootDiscovery[]> {
  // Root order defines shadow precedence: project roots outrank user roots, and
  // within a tier the Agent Skills default leads, then compatibility catalogs.
  const resolvedCwd = resolve(cwd)
  const resolvedHome = resolve(userHome)
  const roots: readonly SkillRoot[] = SKILL_ROOTS.map(({ source, scope, directory }) => ({
    source,
    path: scope === 'project' ? resolve(resolvedCwd, directory) : join(resolvedHome, directory),
    owner: scope === 'project' ? resolvedCwd : resolvedHome
  }))
  return mapDiscovery(roots, MAX_CONCURRENT_ROOTS, (root) => discoverRoot(root, options))
}

export { discoverSkillRoots, formatSkill, formatSkillHeader }
export type { RootDiscovery }
