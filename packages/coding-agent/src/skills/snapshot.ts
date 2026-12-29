import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { SkillCollision, SkillDocument, SkillSource } from '@mico/protocol'
import {
  clearSkillSnapshotCache,
  getSkillSnapshotCacheStats,
  registerSkillCacheClearHook,
  sameStatIdentity,
  type SkillSnapshotCacheStats
} from './cache'
import {
  buildL0SkillDomainMap,
  skillCatalog,
  skillSettingsCatalog,
  type SkillL0DomainCluster,
  type SkillL0DomainMap
} from './catalog-builder'
import { discoverSkillRoots, formatSkill } from './discovery'
import type {
  RegisteredSkill,
  SkillDiagnostic,
  SkillMetadata,
  SkillPreferences,
  SkillSnapshot,
  SkillSnapshotOptions,
  SkillTrustPolicy
} from './types'
import {
  MAX_SKILL_DOCUMENT_BYTES,
  MAX_SKILL_RESOURCE_BYTES,
  readSkillFile,
  readSkillFileWithStat,
  resolveResourcePath
} from './files'
import { detectSkillCollisions } from './lint'
import { SKILL_ROOTS, skillScope, type SkillRootDescriptor } from './roots'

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

function isBlockedByTrustPolicy(
  grade: SkillMetadata['trustGrade'],
  trustPolicy: SkillTrustPolicy | undefined
): boolean {
  if (grade === 'REJECT') return true
  if (trustPolicy === 'block-unsafe') return grade === 'UNSAFE'
  if (trustPolicy === 'safe-only') return grade === 'UNSAFE' || grade === 'CAUTION'
  return false
}

const MAX_COLLISION_CACHE_ENTRIES = 16
const skillCollisionCache = new Map<string, ReadonlyMap<string, readonly SkillCollision[]>>()

registerSkillCacheClearHook(() => {
  skillCollisionCache.clear()
})

function resolveCachedSkillCollisions(
  enabledWinners: readonly RegisteredSkill[],
  bypassCache?: boolean
): ReadonlyMap<string, readonly SkillCollision[]> {
  if (enabledWinners.length <= 1) {
    return new Map()
  }
  if (bypassCache === true) {
    return detectSkillCollisions(
      enabledWinners.map(({ metadata }) => ({
        id: metadata.id,
        name: metadata.name,
        description: metadata.description,
        whenToUse: metadata.whenToUse
      }))
    )
  }
  const hash = createHash('sha256')
  for (const skill of enabledWinners) {
    hash.update(`${skill.metadata.id}\0${skill.contentHash}\n`)
  }
  const cacheKey = hash.digest('hex')
  const cached = skillCollisionCache.get(cacheKey)
  if (cached !== undefined) {
    skillCollisionCache.delete(cacheKey)
    skillCollisionCache.set(cacheKey, cached)
    return cached
  }
  const computed = detectSkillCollisions(
    enabledWinners.map(({ metadata }) => ({
      id: metadata.id,
      name: metadata.name,
      description: metadata.description,
      whenToUse: metadata.whenToUse
    }))
  )
  skillCollisionCache.set(cacheKey, computed)
  while (skillCollisionCache.size > MAX_COLLISION_CACHE_ENTRIES) {
    const oldestKey = skillCollisionCache.keys().next().value
    if (oldestKey === undefined) break
    skillCollisionCache.delete(oldestKey)
  }
  return computed
}

/** Captures catalog and skill documents once for a turn; resource text is read on demand. */
async function createSkillSnapshot(
  cwd: string,
  userHome: string = homedir(),
  preferences?: SkillPreferences,
  options: SkillSnapshotOptions = {}
): Promise<SkillSnapshot & { readonly loadDocument: (id: string) => Promise<SkillDocument> }> {
  const discoveries = await discoverSkillRoots(cwd, userHome, options)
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

  // Compute stripped-positive TF-IDF collisions across active winning skills (memoized by active content digest).
  const collisionMap = resolveCachedSkillCollisions(enabledWinners, options.bypassCache)
  const registered: RegisteredSkill[] = enabledWinners.map((skill) => {
    const collisions = collisionMap.get(skill.metadata.id)
    const trustDisabled = isBlockedByTrustPolicy(
      skill.metadata.trustGrade,
      preferences?.trustPolicy
    )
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

export {
  buildL0SkillDomainMap,
  clearSkillSnapshotCache,
  createSkillSnapshot,
  getSkillSnapshotCacheStats,
  SKILL_ROOTS,
  skillCatalog,
  skillSettingsCatalog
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
