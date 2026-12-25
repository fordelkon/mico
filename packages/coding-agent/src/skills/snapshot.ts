import { createHash } from 'node:crypto'
import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, relative, resolve, sep } from 'node:path'
import type {
  SkillCatalog,
  SkillCollision,
  SkillDocument,
  SkillLintWarning,
  SkillSource,
  SkillTrustFinding,
  SkillTrustGrade
} from '../contracts'
import { parseSkillDocument } from './document'
import {
  assertContained,
  assertOutputSize,
  MAX_SKILL_DOCUMENT_BYTES,
  MAX_SKILL_RESOURCE_BYTES,
  readSkillFile,
  readSkillFileWithStat,
  resolveResourcePath,
  toStatIdentity,
  type SkillFileStatIdentity
} from './files'
import { detectSkillCollisions, lintSkillDocument } from './lint'
import { PROJECT_SKILL_ROOTS } from './roots'
import { gradeSkillTrust } from './trust'

const MAX_STAT_CACHE_ENTRIES = 2_048
const MAX_STAT_CACHE_DOCUMENT_BYTES = 16 * 1024 * 1024
const MAX_SKILL_TRUST_FINDINGS = 32
const MAX_CONCURRENT_ROOTS = 4
const MAX_CONCURRENT_PROBES_PER_ROOT = 16

const TRUST_SEVERITY_TO_GRADE = {
  caution: 'CAUTION',
  unsafe: 'UNSAFE',
  reject: 'REJECT'
} as const satisfies Record<'caution' | 'unsafe' | 'reject', SkillTrustGrade>

interface SkillRootDescriptor {
  readonly source: SkillSource
  readonly scope: 'project' | 'user'
  readonly directory: string
  readonly displayPath: string
  readonly writable: boolean
}

const PROJECT_SCOPE = 'project' as const
const USER_SCOPE = 'user' as const

/** All 12 recognized skill roots in exact shadow-precedence order. */
const SKILL_ROOTS: readonly SkillRootDescriptor[] = Object.freeze([
  ...PROJECT_SKILL_ROOTS.map(({ source, directory }) =>
    Object.freeze({
      source,
      scope: PROJECT_SCOPE,
      directory,
      displayPath: directory.replaceAll('\\', '/'),
      writable: source === 'project-agents'
    })
  ),
  Object.freeze({
    source: 'user-agents',
    scope: USER_SCOPE,
    directory: join('.agents', 'skills'),
    displayPath: '~/.agents/skills',
    writable: true
  }),
  Object.freeze({
    source: 'user-claude',
    scope: USER_SCOPE,
    directory: join('.claude', 'skills'),
    displayPath: '~/.claude/skills',
    writable: false
  }),
  Object.freeze({
    source: 'user-config-agents',
    scope: USER_SCOPE,
    directory: join('.config', 'agents', 'skills'),
    displayPath: '~/.config/agents/skills',
    writable: false
  }),
  Object.freeze({
    source: 'user-codex',
    scope: USER_SCOPE,
    directory: join('.codex', 'skills'),
    displayPath: '~/.codex/skills',
    writable: false
  }),
  Object.freeze({
    source: 'user-cursor',
    scope: USER_SCOPE,
    directory: join('.cursor', 'skills'),
    displayPath: '~/.cursor/skills',
    writable: false
  }),
  Object.freeze({
    source: 'user-gemini',
    scope: USER_SCOPE,
    directory: join('.gemini', 'skills'),
    displayPath: '~/.gemini/skills',
    writable: false
  })
])

interface SkillMetadata {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly source: SkillSource
  readonly baseDirectory: string
  readonly disableModelInvocation: boolean
  readonly userInvocable: boolean
  readonly whenToUse?: string
  readonly whenNotToUse?: string
  readonly excludes?: readonly string[]
  readonly domain?: string
  readonly tags?: readonly string[]
  readonly trustGrade?: SkillTrustGrade
  readonly trustFindings?: readonly SkillTrustFinding[]
  readonly lintWarnings?: readonly SkillLintWarning[]
  readonly collisions?: readonly SkillCollision[]
  readonly bodyLines?: number
  readonly canonicalPath?: string
  readonly contentHash?: string
  readonly statIdentity?: SkillFileStatIdentity
}

interface SkillDiagnostic {
  readonly source: SkillSource
  readonly path: string
  readonly message: string
}

interface SkillSnapshot {
  readonly skills: readonly SkillMetadata[]
  readonly diagnostics: readonly SkillDiagnostic[]
  load(idOrName: string): Promise<string>
  loadForUser(id: string, selection?: { displayName: string }): Promise<string>
  readResource(idOrName: string, relativePath: string): Promise<string>
  readDocument(id: string): SkillDocument
  loadDocument?(id: string): Promise<SkillDocument>
  readSkillBody(idOrName: string): Promise<string>
}

type SkillTrustPolicy = 'reject-only' | 'block-unsafe' | 'safe-only'

interface SkillPreferences {
  readonly manualOnly?: boolean
  readonly suggestExtraction?: boolean
  readonly trustPolicy?: SkillTrustPolicy
  readonly disabledSources: readonly SkillSource[]
  readonly disabledSkills: readonly string[]
  readonly favorites?: readonly string[]
}

interface SkillSnapshotOptions {
  /** Skip retaining SKILL.md bodies in memory; load individual bodies lazily on demand. */
  readonly lazyBody?: boolean
  /** Bypass the cross-call stat-gate cache (forces fresh file reads). */
  readonly bypassCache?: boolean
}

interface SkillSnapshotCacheStats {
  readonly entries: number
  readonly hits: number
  readonly misses: number
  readonly cachedDocumentBytes: number
}

interface SkillL0DomainCluster {
  readonly domain: string
  readonly count: number
  readonly sampleSlugs: readonly string[]
}

interface SkillL0DomainMap {
  readonly text: string
  readonly pinnedIds: readonly string[]
  readonly omittedCount: number
  readonly mode: 'empty' | 'full' | 'clustered'
  readonly domains: readonly SkillL0DomainCluster[]
}

interface DiscoveryDiagnostic extends SkillDiagnostic {
  readonly rejectedCanonicalDocument?: string
}

interface RegisteredSkill {
  readonly canonicalDocument: string
  readonly metadata: SkillMetadata
  readonly lexicalDirectory: string
  readonly bodyOffset: number
  readonly contentHash: string
  readonly statIdentity: SkillFileStatIdentity
  readonly document?: string
}

interface CachedSkillParse {
  readonly folderName: string
  readonly identity: SkillFileStatIdentity
  readonly contentHash: string
  readonly name: string
  readonly description: string
  readonly disableModelInvocation: boolean
  readonly userInvocable: boolean
  readonly whenToUse?: string
  readonly whenNotToUse?: string
  readonly excludes?: readonly string[]
  readonly domain?: string
  readonly tags?: readonly string[]
  readonly trustGrade: SkillTrustGrade
  readonly trustFindings: readonly SkillTrustFinding[]
  readonly trustRejectMessages: readonly string[]
  readonly lintWarnings: readonly SkillLintWarning[]
  readonly parserWarnings: readonly string[]
  readonly bodyOffset: number
  readonly bodyLines: number
  readonly formattedFullDocumentBytes: number
  pinnedDocument?: string
  pinnedDocumentBytes: number
}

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

const statGateCache = new Map<string, CachedSkillParse>()
let statCacheHits = 0
let statCacheMisses = 0
let statCacheDocumentBytes = 0

function clearSkillSnapshotCache(): void {
  statGateCache.clear()
  statCacheHits = 0
  statCacheMisses = 0
  statCacheDocumentBytes = 0
}

function getSkillSnapshotCacheStats(): SkillSnapshotCacheStats {
  return {
    entries: statGateCache.size,
    hits: statCacheHits,
    misses: statCacheMisses,
    cachedDocumentBytes: statCacheDocumentBytes
  }
}

function sameStatIdentity(a: SkillFileStatIdentity, b: SkillFileStatIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.size === b.size
  )
}

function setStatGateEntry(canonicalDocument: string, entry: CachedSkillParse): void {
  const existing = statGateCache.get(canonicalDocument)
  if (existing) {
    statCacheDocumentBytes -= existing.pinnedDocumentBytes
    statGateCache.delete(canonicalDocument)
  }
  statGateCache.set(canonicalDocument, entry)
  statCacheDocumentBytes += entry.pinnedDocumentBytes

  while (statGateCache.size > MAX_STAT_CACHE_ENTRIES) {
    const oldestKey = statGateCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = statGateCache.get(oldestKey)
    if (oldest) statCacheDocumentBytes -= oldest.pinnedDocumentBytes
    statGateCache.delete(oldestKey)
  }

  if (statCacheDocumentBytes > MAX_STAT_CACHE_DOCUMENT_BYTES) {
    for (const cached of statGateCache.values()) {
      if (statCacheDocumentBytes <= MAX_STAT_CACHE_DOCUMENT_BYTES) break
      if (cached.pinnedDocumentBytes > 0) {
        statCacheDocumentBytes -= cached.pinnedDocumentBytes
        cached.pinnedDocument = undefined
        cached.pinnedDocumentBytes = 0
      }
    }
  }
}

function skillScope(source: SkillSource): 'project' | 'user' {
  return source.startsWith('project-') ? 'project' : 'user'
}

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

type MutableSkillMetadata = {
  id: string
  name: string
  description: string
  source: SkillSource
  baseDirectory: string
  disableModelInvocation: boolean
  userInvocable: boolean
  whenToUse?: string
  whenNotToUse?: string
  excludes?: readonly string[]
  domain?: string
  tags?: readonly string[]
  trustGrade: SkillTrustGrade
  trustFindings?: readonly SkillTrustFinding[]
  lintWarnings?: readonly SkillLintWarning[]
  collisions?: readonly SkillCollision[]
  bodyLines: number
  canonicalPath: string
  contentHash: string
  statIdentity: SkillFileStatIdentity
}

type ClusterLineFormatResult = {
  readonly line: string
  readonly sampleSlugs: string[]
}

function buildSkillMetadata(
  source: SkillSource,
  baseDirectory: string,
  canonicalDocument: string,
  parsed: CachedSkillParse,
  collisions?: readonly SkillCollision[]
): SkillMetadata {
  const metadata: MutableSkillMetadata = {
    id: `${source}:${parsed.name}`,
    name: parsed.name,
    description: parsed.description,
    source,
    baseDirectory,
    disableModelInvocation: parsed.disableModelInvocation || parsed.trustGrade === 'REJECT',
    userInvocable: parsed.userInvocable,
    trustGrade: parsed.trustGrade,
    bodyLines: parsed.bodyLines,
    canonicalPath: canonicalDocument,
    contentHash: parsed.contentHash,
    statIdentity: parsed.identity
  }
  if (parsed.whenToUse !== undefined) metadata.whenToUse = parsed.whenToUse
  if (parsed.whenNotToUse !== undefined) metadata.whenNotToUse = parsed.whenNotToUse
  if (parsed.excludes !== undefined) metadata.excludes = parsed.excludes
  if (parsed.domain !== undefined) metadata.domain = parsed.domain
  if (parsed.tags !== undefined) metadata.tags = parsed.tags
  if (parsed.trustFindings.length > 0)
    metadata.trustFindings = Object.freeze([...parsed.trustFindings])
  if (parsed.lintWarnings.length > 0)
    metadata.lintWarnings = Object.freeze([...parsed.lintWarnings])
  if (collisions && collisions.length > 0) metadata.collisions = Object.freeze([...collisions])
  return Object.freeze(metadata)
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
    let cachedEntry: CachedSkillParse | undefined
    if (!options.bypassCache) {
      const candidate = statGateCache.get(canonicalDocument)
      if (candidate && candidate.folderName === folderName) {
        const currentStat = await stat(canonicalDocument, { bigint: true })
        if (currentStat.isFile()) {
          const currentIdentity = toStatIdentity(currentStat)
          if (
            sameStatIdentity(candidate.identity, currentIdentity) &&
            (lazyBody || candidate.pinnedDocument !== undefined)
          ) {
            // Re-check lexical target resolves to the same canonical path to preserve TOCTOU guard.
            if ((await realpath(path)) !== canonicalDocument) {
              throw new Error('Skill resource path changed while reading. Retry in a new turn.')
            }
            cachedEntry = candidate
            statCacheHits += 1
          }
        }
      }
    }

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
      statCacheMisses += 1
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

      entry = {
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
      documentText = pinnedDocument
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

    return {
      kind: 'skill',
      skill,
      diagnostics: entryDiagnostics
    }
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

function resolveSkill(skills: readonly RegisteredSkill[], idOrName: string): RegisteredSkill {
  const skill = skills.find(
    ({ metadata }) => metadata.id === idOrName || metadata.name === idOrName
  )
  if (!skill)
    throw new Error(`Unknown skill "${idOrName}". Use a name or ID from this turn's catalog.`)
  return skill
}

async function readSkillDocumentLazily(skill: RegisteredSkill): Promise<string> {
  if ((await realpath(skill.lexicalDirectory)) !== skill.metadata.baseDirectory) {
    throw new Error(
      'Skill directory changed after this turn started. Start a new turn to rediscover it.'
    )
  }
  const path = join(skill.lexicalDirectory, 'SKILL.md')
  const { text, identity } = await readSkillFileWithStat(
    skill.metadata.baseDirectory,
    path,
    MAX_SKILL_DOCUMENT_BYTES,
    skill.canonicalDocument
  )
  if (!sameStatIdentity(skill.statIdentity, identity)) {
    throw new Error(
      'Skill document changed after this turn started. Start a new turn to rediscover it.'
    )
  }
  return text
}

async function resolveSkillBodyText(skill: RegisteredSkill): Promise<string> {
  if (skill.document !== undefined) return skill.document.slice(skill.bodyOffset)
  const text = await readSkillDocumentLazily(skill)
  return text.slice(skill.bodyOffset)
}

async function readResource(skill: RegisteredSkill, relativePath: string): Promise<string> {
  try {
    const path = resolveResourcePath(skill.metadata.baseDirectory, relativePath)
    if (path === join(skill.metadata.baseDirectory, 'SKILL.md')) {
      const content = skill.document ?? (await readSkillDocumentLazily(skill))
      return formatSkill(skill, relativePath, content, MAX_SKILL_DOCUMENT_BYTES)
    }
    if ((await realpath(skill.lexicalDirectory)) !== skill.metadata.baseDirectory) {
      throw new Error(
        'Skill directory changed after this turn started. Start a new turn to rediscover it.'
      )
    }
    const prefix = formatSkill(skill, relativePath, '', MAX_SKILL_RESOURCE_BYTES)
    const budget = MAX_SKILL_RESOURCE_BYTES - Buffer.byteLength(prefix, 'utf8')
    const text = await readSkillFile(skill.metadata.baseDirectory, path, budget)
    return formatSkill(skill, relativePath, text, MAX_SKILL_RESOURCE_BYTES)
  } catch (error) {
    throw new Error(
      `Cannot read skill resource "${relativePath}" for "${skill.metadata.name}": ${error instanceof Error ? error.message : 'Unknown filesystem error'}`,
      { cause: error }
    )
  }
}

/** Captures catalog and skill documents once for a turn; resource text is read on demand. */
async function createSkillSnapshot(
  cwd: string,
  userHome: string = homedir(),
  preferences?: SkillPreferences,
  options: SkillSnapshotOptions = {}
): Promise<SkillSnapshot & { readonly loadDocument: (id: string) => Promise<SkillDocument> }> {
  // Root order defines shadow precedence: project roots outrank user roots, and
  // within a tier the Agent Skills default leads, then compatibility catalogs.
  const resolvedCwd = resolve(cwd)
  const resolvedHome = resolve(userHome)
  const roots: readonly SkillRoot[] = SKILL_ROOTS.map(({ source, scope, directory }) => ({
    source,
    path: scope === 'project' ? resolve(resolvedCwd, directory) : join(resolvedHome, directory),
    owner: scope === 'project' ? resolvedCwd : resolvedHome
  }))
  const discoveries = await mapDiscovery(roots, MAX_CONCURRENT_ROOTS, (root) =>
    discoverRoot(root, options)
  )
  const discoveredSkills = discoveries.flatMap(({ skills }) => skills)
  const validatedDocuments = new Set<string>()
  const allSkills = discoveredSkills.filter(({ canonicalDocument }) => {
    if (validatedDocuments.has(canonicalDocument)) return false
    validatedDocuments.add(canonicalDocument)
    return true
  })
  const diagnostics = discoveries
    .flatMap(({ diagnostics }) => diagnostics)
    .filter(
      ({ rejectedCanonicalDocument }) =>
        !rejectedCanonicalDocument || !validatedDocuments.has(rejectedCanonicalDocument)
    )
  const byName = new Map<string, RegisteredSkill>()
  for (const skill of allSkills) {
    if (!byName.has(skill.metadata.name)) byName.set(skill.metadata.name, skill)
  }
  const winners = [...byName.values()]
  const shadowed = allSkills
    .filter((skill) => {
      const winner = byName.get(skill.metadata.name)!
      if (winner === skill) return false
      // Compatibility copies stay quiet only within the same scope tier and
      // only while the documents remain byte-identical; cross-tier overrides
      // and divergent documents keep their shadowing notice.
      return (
        skillScope(winner.metadata.source) !== skillScope(skill.metadata.source) ||
        winner.contentHash !== skill.contentHash
      )
    })
    .map(({ metadata, lexicalDirectory }) => ({
      source: metadata.source,
      path: join(lexicalDirectory, 'SKILL.md'),
      message: `Skill "${metadata.name}" is shadowed by a higher-priority skill with the same name.`
    }))
  // Resolve collisions first so disabling a skill never activates an unreviewed copy.
  const disabledIds = new Set(preferences?.disabledSkills)
  const enabledWinners = winners.filter(
    ({ metadata }) =>
      !preferences?.disabledSources.includes(metadata.source) && !disabledIds.has(metadata.id)
  )

  // Compute stripped-positive TF-IDF collisions across active winning skills.
  const collisionMap = detectSkillCollisions(
    enabledWinners.map(({ metadata }) => ({
      id: metadata.id,
      name: metadata.name,
      description: metadata.description,
      whenToUse: metadata.whenToUse
    }))
  )
  const isBlockedByTrustPolicy = (grade: SkillMetadata['trustGrade']): boolean => {
    if (grade === 'REJECT') return true
    if (preferences?.trustPolicy === 'block-unsafe') return grade === 'UNSAFE'
    if (preferences?.trustPolicy === 'safe-only') return grade === 'UNSAFE' || grade === 'CAUTION'
    return false
  }
  const registered: RegisteredSkill[] = enabledWinners.map((skill) => {
    const collisions = collisionMap.get(skill.metadata.id)
    const trustDisabled = isBlockedByTrustPolicy(skill.metadata.trustGrade)
    const nextDisableModel = skill.metadata.disableModelInvocation || trustDisabled
    if (
      (!collisions || collisions.length === 0) &&
      nextDisableModel === skill.metadata.disableModelInvocation
    ) {
      return skill
    }
    const nextMetadata: SkillMetadata =
      collisions && collisions.length > 0
        ? {
            ...skill.metadata,
            disableModelInvocation: nextDisableModel,
            collisions: Object.freeze([...collisions])
          }
        : {
            ...skill.metadata,
            disableModelInvocation: nextDisableModel
          }
    return {
      ...skill,
      metadata: Object.freeze(nextMetadata)
    }
  })

  return Object.freeze({
    skills: Object.freeze(registered.map(({ metadata }) => metadata)),
    diagnostics: Object.freeze(
      [...diagnostics, ...shadowed].map(({ source, path, message }) =>
        Object.freeze({ source, path, message })
      )
    ),
    async load(idOrName: string): Promise<string> {
      const skill = resolveSkill(registered, idOrName)
      const body = await resolveSkillBodyText(skill)
      return formatSkill(skill, 'SKILL.md', body, MAX_SKILL_DOCUMENT_BYTES)
    },
    async loadForUser(id: string, selection?: { displayName: string }): Promise<string> {
      const skill = registered.find(({ metadata }) => metadata.id === id)
      if (!skill)
        throw new Error(`Unknown skill "${id}". Refresh the skill catalog and select it again.`)
      if (!skill.metadata.userInvocable) {
        throw new Error(
          `Skill "${skill.metadata.name}" cannot be invoked by users. Select another skill.`
        )
      }
      if (selection && skill.metadata.name !== selection.displayName)
        throw new Error(
          'The selected skill identity changed. Refresh the catalog and select it again.'
        )
      const body = await resolveSkillBodyText(skill)
      return formatSkill(skill, 'SKILL.md', body, MAX_SKILL_DOCUMENT_BYTES)
    },
    async readResource(idOrName: string, relativePath: string): Promise<string> {
      return readResource(resolveSkill(registered, idOrName), relativePath)
    },
    readDocument(id: string): SkillDocument {
      const skill = registered.find(({ metadata }) => metadata.id === id)
      if (!skill) throw new Error('Unknown skill. Refresh the catalog and select it again.')
      if (skill.document === undefined) {
        throw new Error(
          'Skill document was opened in lazy mode. Use loadDocument(id) or create a non-lazy snapshot.'
        )
      }
      return { content: skill.document, body: skill.document.slice(skill.bodyOffset) }
    },
    async loadDocument(id: string): Promise<SkillDocument> {
      const skill = registered.find(({ metadata }) => metadata.id === id)
      if (!skill) throw new Error('Unknown skill. Refresh the catalog and select it again.')
      if (skill.document !== undefined) {
        return { content: skill.document, body: skill.document.slice(skill.bodyOffset) }
      }
      const text = await readSkillDocumentLazily(skill)
      return { content: text, body: text.slice(skill.bodyOffset) }
    },
    async readSkillBody(idOrName: string): Promise<string> {
      const skill = resolveSkill(registered, idOrName)
      const text = await readSkillDocumentLazily(skill)
      return text.slice(skill.bodyOffset)
    }
  })
}

function inferSkillDomain(skill: Pick<SkillMetadata, 'domain' | 'name'>): string {
  if (skill.domain?.trim()) return skill.domain.trim().toLowerCase()
  const prefix = skill.name.split(/[-._]/)[0]?.toLowerCase() ?? ''
  return prefix.length >= 2 ? prefix : 'general'
}

function truncatePreview(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const end = Math.max(1, maxChars - 1)
  const last = text.charCodeAt(end - 1)
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end).trimEnd()}…`
}

function sliceUtf8Bounded(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let low = 0
  let high = Math.min(text.length, maxBytes)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const slice = text.slice(0, mid)
    if (Buffer.byteLength(slice, 'utf8') <= maxBytes) low = mid
    else high = mid - 1
  }
  const end =
    low > 0 &&
    low < text.length &&
    text.charCodeAt(low - 1) >= 0xd800 &&
    text.charCodeAt(low - 1) <= 0xdbff
      ? low - 1
      : low
  return text.slice(0, end)
}

/**
 * Pure fair water-filling L0 skill domain map replacing the binary 4 KiB cliff:
 * - If all model-invocable skills fit within `maxBytes`, pins every entry verbatim.
 * - Otherwise pins top project skills within a capped share and clusters remaining
 *   skills into fair water-filled `domain(count): slug1, slug2...` digest lines so
 *   no single giant domain starves smaller domains.
 */
function buildL0SkillDomainMap(
  skills: readonly SkillMetadata[],
  maxBytes = 4096,
  favoriteSet?: ReadonlySet<string>
): SkillL0DomainMap {
  const budget = Math.max(128, Math.trunc(maxBytes))
  const eligible = skills.filter((skill) => !skill.disableModelInvocation)
  if (eligible.length === 0) {
    return { text: '', pinnedIds: [], omittedCount: 0, mode: 'empty', domains: [] }
  }

  const fullRows = eligible.map(({ id, description }) => JSON.stringify({ id, description }))
  const fullText = fullRows.join('\n')
  if (Buffer.byteLength(fullText, 'utf8') <= budget) {
    return {
      text: fullText,
      pinnedIds: eligible.map((skill) => skill.id),
      omittedCount: 0,
      mode: 'full',
      domains: []
    }
  }

  const footer = `${eligible.length} skills. Use LoadSkill directly for a matching ID. Otherwise use SearchSkills.`
  const footerBytes = Buffer.byteLength(footer, 'utf8') + 1
  const availableBudget = Math.max(0, budget - footerBytes)

  // Pin top project skills using up to 40% of available budget so small project catalogs stay visible.
  const pinBudget = Math.floor(availableBudget * 0.4)
  const pinnedLines: string[] = []
  const pinnedIds: string[] = []
  const pinnedSet = new Set<string>()
  let pinnedBytes = 0

  const projectSkills = eligible.filter((skill) => skillScope(skill.source) === 'project')
  for (const skill of projectSkills) {
    const row = JSON.stringify({
      id: skill.id,
      description: truncatePreview(skill.description, 140)
    })
    const rowBytes = Buffer.byteLength(row, 'utf8') + 1
    if (pinnedBytes + rowBytes > pinBudget) break
    pinnedLines.push(row)
    pinnedIds.push(skill.id)
    pinnedSet.add(skill.id)
    pinnedBytes += rowBytes
  }

  // Group remaining unpinned skills by domain.
  const remaining = eligible.filter((skill) => !pinnedSet.has(skill.id))
  const grouped = new Map<string, SkillMetadata[]>()
  for (const skill of remaining) {
    const domain = inferSkillDomain(skill)
    const bucket = grouped.get(domain)
    if (bucket) bucket.push(skill)
    else grouped.set(domain, [skill])
  }

  const domainEntries = [...grouped.entries()]
    .map(([domain, items]) => ({
      domain,
      items: items.sort((a, b) => {
        if (favoriteSet && favoriteSet.size > 0) {
          const aFav = favoriteSet.has(a.id)
          const bFav = favoriteSet.has(b.id)
          if (aFav !== bFav) return aFav ? -1 : 1
        }
        return a.name.localeCompare(b.name, 'en')
      }),
      hasProject: items.some((item) => skillScope(item.source) === 'project')
    }))
    .sort((a, b) => {
      if (a.hasProject !== b.hasProject) return a.hasProject ? -1 : 1
      return a.domain.localeCompare(b.domain, 'en')
    })

  const digestBudget = Math.max(0, availableBudget - pinnedBytes)

  // Fair water-filling across domains: compute full line for each domain, then allocate
  // equal shares and redistribute surplus from small domains to larger ones.
  const formatClusterLine = (
    domain: string,
    items: readonly SkillMetadata[],
    limitBytes: number
  ): ClusterLineFormatResult => {
    const prefix = `${domain}(${items.length}): `
    const prefixBytes = Buffer.byteLength(prefix, 'utf8')
    if (limitBytes <= prefixBytes + 4) {
      const compact = `${domain}(${items.length})`
      return { line: sliceUtf8Bounded(compact, limitBytes), sampleSlugs: [] }
    }
    const sampleSlugs: string[] = []
    let current = prefix
    for (let i = 0; i < items.length; i++) {
      const slug = items[i].name
      const moreCount = items.length - (i + 1)
      const suffix = moreCount > 0 ? ` (+${moreCount})` : ''
      const sep = sampleSlugs.length > 0 ? ', ' : ''
      const candidate = `${current}${sep}${slug}${suffix}`
      if (Buffer.byteLength(candidate, 'utf8') > limitBytes) break
      current = `${current}${sep}${slug}`
      sampleSlugs.push(slug)
    }
    const omittedInCluster = items.length - sampleSlugs.length
    if (sampleSlugs.length === 0) {
      const compact = `${domain}(${items.length})`
      return { line: sliceUtf8Bounded(compact, limitBytes), sampleSlugs: [] }
    }
    const finalLine = omittedInCluster > 0 ? `${current} (+${omittedInCluster})` : current
    return { line: finalLine, sampleSlugs }
  }

  // Determine how many domains fit (each needs at least its compact `domain(N)` header + newline).
  const activeDomains: typeof domainEntries = []
  let minRequired = 0
  for (const entry of domainEntries) {
    const minLineBytes = Buffer.byteLength(`${entry.domain}(${entry.items.length})`, 'utf8') + 1
    if (minRequired + minLineBytes > digestBudget) break
    activeDomains.push(entry)
    minRequired += minLineBytes
  }

  const fullNeeds = activeDomains.map((entry) => {
    const full = `${entry.domain}(${entry.items.length}): ${entry.items.map((item) => item.name).join(', ')}`
    return Buffer.byteLength(full, 'utf8') + 1
  })

  // Water-filling allocation in bytes per active domain (including 1-byte newline).
  const allocations = Array.from({ length: activeDomains.length }, () => 0)
  const unsettled = new Set<number>(activeDomains.map((_, idx) => idx))
  let pool = digestBudget
  while (unsettled.size > 0 && pool > 0) {
    const share = Math.floor(pool / unsettled.size)
    if (share <= 0) break
    let settledAny = false
    for (const idx of unsettled) {
      const needed = fullNeeds[idx] - allocations[idx]
      if (needed <= share) {
        allocations[idx] += needed
        pool -= needed
        unsettled.delete(idx)
        settledAny = true
      }
    }
    if (!settledAny) {
      for (const idx of unsettled) {
        allocations[idx] += share
        pool -= share
      }
      // Distribute tiny remainder bytes round-robin.
      for (const idx of unsettled) {
        if (pool <= 0) break
        allocations[idx] += 1
        pool -= 1
      }
      break
    }
  }

  const digestLines: string[] = []
  const domains: SkillL0DomainCluster[] = []
  for (let i = 0; i < activeDomains.length; i++) {
    const entry = activeDomains[i]
    const lineBudget = Math.max(0, allocations[i] - 1)
    if (lineBudget <= 0) continue
    const formatted = formatClusterLine(entry.domain, entry.items, lineBudget)
    digestLines.push(formatted.line)
    domains.push({
      domain: entry.domain,
      count: entry.items.length,
      sampleSlugs: formatted.sampleSlugs
    })
  }

  const parts = [...pinnedLines, ...digestLines, footer].filter(Boolean)
  let text = parts.join('\n')
  if (Buffer.byteLength(text, 'utf8') > budget) {
    text = sliceUtf8Bounded(text, budget)
  }

  return {
    text,
    pinnedIds,
    omittedCount: remaining.length,
    mode: 'clustered',
    domains
  }
}

export type {
  SkillDiagnostic,
  SkillL0DomainCluster,
  SkillL0DomainMap,
  SkillMetadata,
  SkillPreferences,
  SkillRootDescriptor,
  SkillSnapshot,
  SkillSnapshotCacheStats,
  SkillSnapshotOptions,
  SkillSource,
  SkillTrustPolicy
}

function toCatalogEntry(skill: SkillMetadata): SkillCatalog['skills'][number] {
  const entry: SkillCatalog['skills'][number] = {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    source: skill.source,
    userInvocable: skill.userInvocable,
    disableModelInvocation: skill.disableModelInvocation
  }
  if (skill.whenToUse !== undefined) entry.whenToUse = skill.whenToUse
  if (skill.whenNotToUse !== undefined) entry.whenNotToUse = skill.whenNotToUse
  if (skill.excludes !== undefined) entry.excludes = [...skill.excludes]
  if (skill.domain !== undefined) entry.domain = skill.domain
  if (skill.tags !== undefined) entry.tags = [...skill.tags]
  if (skill.trustGrade !== undefined) entry.trustGrade = skill.trustGrade
  if (skill.trustFindings && skill.trustFindings.length > 0)
    entry.trustFindings = [...skill.trustFindings]
  if (skill.lintWarnings && skill.lintWarnings.length > 0)
    entry.lintWarnings = [...skill.lintWarnings]
  if (skill.collisions && skill.collisions.length > 0) entry.collisions = [...skill.collisions]
  if (skill.bodyLines !== undefined) entry.bodyLines = skill.bodyLines
  return entry
}

/** Renderer catalog deliberately omits native base directories and hidden skills. */
function skillCatalog(snapshot: SkillSnapshot): SkillCatalog {
  const catalog = skillSettingsCatalog(snapshot)
  return { ...catalog, skills: catalog.skills.filter(({ userInvocable }) => userInvocable) }
}

/** Browsing includes model-only skills without exposing filesystem access. */
function skillSettingsCatalog(snapshot: SkillSnapshot): SkillCatalog {
  return {
    skills: snapshot.skills.map(toCatalogEntry),
    diagnostics: snapshot.diagnostics.map(({ path, source, message }) => ({
      path,
      source,
      message: `Skill discovery notice for this entry: ${message} Review the reported issue, then refresh the catalog.`
    }))
  }
}

export {
  buildL0SkillDomainMap,
  clearSkillSnapshotCache,
  createSkillSnapshot,
  getSkillSnapshotCacheStats,
  SKILL_ROOTS,
  skillCatalog,
  skillSettingsCatalog
}
