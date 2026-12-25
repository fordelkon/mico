import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { JsonDocument } from '@main/data/atomic-json'
import type { CatalogStore, StoredSkillEntry } from '@main/data/catalog'
import {
  checkSkillCollisionAgainstCatalog,
  clearSkillSnapshotCache,
  createSkillSnapshot,
  gradeSkillTrust,
  lintSkillDocument,
  MAX_SKILL_DOCUMENT_BYTES,
  parseSkillDocument,
  SKILL_ROOTS,
  skillCatalog,
  skillSettingsCatalog,
  unsafeKnowledgeReason
} from '@mico/coding-agent'
import {
  SkillNameSchema,
  type SkillCatalog,
  type SkillCollision,
  type SkillDocument,
  type SkillLintWarning,
  type SkillSource,
  type SkillTrustFinding,
  type SkillTrustGrade
} from '@mico/coding-agent/contracts'

import { WorkspaceProjectSchema } from '@shared/data/schemas/workspace'
import type {
  SkillDeleteRequest,
  SkillImportPreview,
  SkillOpenFolderRequest,
  SkillSaveRequest,
  SkillSaveResult,
  SkillSettings,
  SkillSourceInfo,
  SkillValidateRequest,
  SkillValidationResult
} from '@shared/ipc/schemas/skill-settings'
import type {
  WorkspaceFilePreview,
  WorkspaceFileTree,
  WorkspaceGitChanges,
  WorkspaceGitFileDiff
} from '@shared/ipc/schemas/workspace-inspector'
import { app } from 'electron'
import * as z from 'zod'

import {
  getWorkspaceGitChanges,
  getWorkspaceGitFileDiff,
  type ListWorkspaceFilesOptions,
  listWorkspaceFiles,
  readWorkspaceFilePreview,
  resolveContainedPath
} from './workspace-inspector'

type StoredWorkspaceProject = {
  id: string
  name: string
  rootPath: string
  archivedAt: number | null
}
type WorkspaceProject = {
  id: string
  name: string
  rootPath: string
  isDefault: boolean
  available: boolean
}
type WorkspaceContext = { kind: 'project'; projectId: string; rootPath: string }
type WorkspaceOpenTarget = {
  readonly rootPath: string
  readonly targetPath: string
  readonly isFile: boolean
}
type StoredWorkspaceCatalog = {
  defaultProjectId: string
  projects: StoredWorkspaceProject[]
  version: 1
}
type WorkspacesDependencies = {
  skillPreferences?: () => SkillSettings
  createId?: () => string
  getUserDataPath?: () => string
  getUserHome?: () => string
  now?: () => number
  catalogStore?: CatalogStore
}
type RequiredWorkspacesDependencies = Required<Omit<WorkspacesDependencies, 'catalogStore'>>
const PersistedWorkspaceProjectSchema = WorkspaceProjectSchema.extend({
  archivedAt: z.number().int().nonnegative().nullable()
}).omit({ isDefault: true, available: true })
const StoredWorkspaceCatalogSchema = z.object({
  defaultProjectId: z.string().trim().min(1),
  projects: z.array(PersistedWorkspaceProjectSchema),
  version: z.literal(1)
})
const defaults: RequiredWorkspacesDependencies = {
  skillPreferences: () => ({
    trustPolicy: 'reject-only',
    disabledSources: [],
    disabledSkills: [],
    favorites: []
  }),
  createId: randomUUID,
  getUserDataPath: () => app.getPath('userData'),
  getUserHome: homedir,
  now: Date.now
}

const TRUST_SEVERITY_TO_GRADE = {
  caution: 'CAUTION',
  unsafe: 'UNSAFE',
  reject: 'REJECT'
} as const satisfies Record<'caution' | 'unsafe' | 'reject', SkillTrustGrade>

function isPathStrictlyInside(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate)
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !isAbsolute(rel)
  )
}

function isPathWithinOrEqual(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate)
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))
  )
}

function isEnoentError(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
}

/**
 * Ensures every existing segment between `realOwner` and `lexicalTarget` stays canonically
 * inside `realOwner` and rejects dangling symlinks or escaping links before any write or mkdir.
 */
async function assertAncestorsContained(realOwner: string, lexicalTarget: string): Promise<void> {
  if (!isPathStrictlyInside(realOwner, lexicalTarget)) {
    throw new Error('Skill path escapes its allowed root directory.')
  }
  const rel = relative(realOwner, lexicalTarget)
  const segments = rel.split(sep).filter(Boolean)
  let cursor = realOwner
  for (const segment of segments) {
    cursor = join(cursor, segment)
    try {
      const info = await lstat(cursor)
      if (info.isSymbolicLink()) {
        let resolved: string
        try {
          resolved = await realpath(cursor)
        } catch {
          throw new Error('Skill path cannot traverse a broken symbolic link.')
        }
        if (!isPathWithinOrEqual(realOwner, resolved)) {
          throw new Error('Skill path escapes its allowed root directory.')
        }
      } else {
        const resolved = await realpath(cursor)
        if (!isPathWithinOrEqual(realOwner, resolved)) {
          throw new Error('Skill path escapes its allowed root directory.')
        }
      }
    } catch (error) {
      if (error instanceof Error && isEnoentError(error)) return
      throw error
    }
  }
}

async function checkContainedDirectoryExists(owner: string, targetDir: string): Promise<boolean> {
  try {
    const canonicalOwner = await realpath(owner)
    const canonicalTarget = await realpath(targetDir)
    if (!isPathStrictlyInside(canonicalOwner, canonicalTarget)) return false
    return (await stat(canonicalTarget)).isDirectory()
  } catch {
    return false
  }
}

async function readBoundedUtf8File(filePath: string, maxBytes: number): Promise<string> {
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  )
  try {
    const fileStat = await handle.stat()
    if (!fileStat.isFile()) {
      throw new Error('Selected skill file must be a regular file.')
    }
    if (fileStat.size > maxBytes) {
      throw new Error(`Skill file exceeds the ${Math.ceil(maxBytes / 1024)} KiB limit.`)
    }
    const cap = Math.min(fileStat.size, maxBytes) + 1
    let buffer = Buffer.alloc(Math.max(cap, 1))
    let bytesRead = 0
    while (true) {
      while (bytesRead < buffer.length) {
        const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead)
        if (result.bytesRead === 0) break
        bytesRead += result.bytesRead
      }
      if (bytesRead < buffer.length || buffer.length > maxBytes) break
      const expanded = Buffer.alloc(maxBytes + 1)
      buffer.copy(expanded, 0, 0, bytesRead)
      buffer = expanded
    }
    if (bytesRead > maxBytes) {
      throw new Error(`Skill file exceeds the ${Math.ceil(maxBytes / 1024)} KiB limit.`)
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead))
    } catch (error) {
      throw new Error('Skill file must contain valid UTF-8 text.', { cause: error })
    }
    if (text.includes('\0')) {
      throw new Error('Skill file must not contain NUL bytes.')
    }
    return text
  } finally {
    await handle.close()
  }
}

type SkillResource = { path: string; data: Buffer; executable: boolean }

/** Only files in a folder selected by the native picker can accompany an import. */
async function readSkillResources(root: string): Promise<SkillResource[]> {
  const resources: SkillResource[] = []
  const directories = [root]
  let remaining = 16 * 1024 * 1024
  for (const directory of directories) {
    if (relative(root, await realpath(directory)) !== relative(root, directory)) {
      throw new Error('Skill folder changed during import. Select the original folder again.')
    }
    for (const item of await readdir(directory, { withFileTypes: true })) {
      if (directory === root && item.name.toLowerCase() === 'skill.md') continue
      if (item.name === '.git') continue
      if (directories.length + resources.length > 512) {
        throw new Error('This skill contains too many files. Choose a smaller skill folder.')
      }
      const path = join(directory, item.name)
      if (item.isDirectory()) {
        directories.push(path)
        continue
      }
      if (!item.isFile() || !isPathStrictlyInside(root, await realpath(path))) {
        throw new Error('Skill folders must contain regular files only. Remove links and retry.')
      }
      const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      )
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size > remaining) {
          throw new Error('Select a skill folder with at most 16 MiB of supporting files.')
        }
        const data = Buffer.alloc(info.size)
        let offset = 0
        while (offset < data.length) {
          const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
          if (!bytesRead) throw new Error('A skill resource changed. Import the folder again.')
          offset += bytesRead
        }
        const unsafe = unsafeKnowledgeReason([
          item.name,
          data.includes(0) ? '' : data.toString('utf8')
        ])
        if (unsafe) throw new Error(`Cannot import ${item.name}. ${unsafe}`)
        remaining -= data.length
        resources.push({ path: relative(root, path), data, executable: Boolean(info.mode & 0o111) })
      } finally {
        await file.close()
      }
    }
  }
  return resources
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (error instanceof Error && isEnoentError(error)) return false
    throw error
  }
}

async function verifyWritableRoot(owner: string, root: string): Promise<void> {
  await assertAncestorsContained(owner, root)
  for (const path of [dirname(root), root]) {
    if ((await exists(path)) && (await lstat(path)).isSymbolicLink()) {
      throw new Error('The skill source is linked to another directory and is read-only.')
    }
  }
}

function deriveFallbackSkillName(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-._]+$/, '')
    .slice(0, 64)
  return SkillNameSchema.safeParse(slug).success ? slug : 'imported-skill'
}

function formatValidationFailure(validation: SkillValidationResult): string {
  if (validation.parseError) return validation.parseError
  if (validation.safetyError) return validation.safetyError
  if (validation.trustGrade === 'REJECT') {
    const details = validation.trustFindings
      .filter((finding) => finding.severity === 'REJECT')
      .map((finding) => `${finding.rule}: ${finding.message}`)
      .join('; ')
    return details
      ? `Skill blocked by trust policy (REJECT): ${details}`
      : 'Skill blocked by trust policy (REJECT).'
  }
  const blockingLint = validation.lintWarnings.filter((warning) => warning.severity === 'error')
  if (blockingLint.length > 0) {
    return `Skill validation failed: ${blockingLint.map((w) => `[${w.rule}] ${w.message}`).join(' ')}`
  }
  return 'Skill failed validation.'
}

type WorkspaceSkillMetadata = Awaited<ReturnType<typeof createSkillSnapshot>>['skills'][number]

type MutableWorkspaceSkillEntry = {
  skillId: string
  name: string
  source: WorkspaceSkillMetadata['source']
  canonicalPath: string
  baseDirectory: string
  dev: string
  ino: string
  mtimeMs: number
  size: number
  contentHash: string
  description: string
  whenToUse?: string
  whenNotToUse?: string
  excludes?: readonly string[]
  domain?: string
  tags?: readonly string[]
  trustGrade: NonNullable<WorkspaceSkillMetadata['trustGrade']>
  userInvocable: boolean
  disableModelInvocation: boolean
  bodyLines: number
  lintWarnings?: WorkspaceSkillMetadata['lintWarnings']
  collisions?: WorkspaceSkillMetadata['collisions']
}

function toStoredSkillEntry(skill: WorkspaceSkillMetadata): StoredSkillEntry {
  const entry: MutableWorkspaceSkillEntry = {
    skillId: skill.id,
    name: skill.name,
    source: skill.source,
    canonicalPath: skill.canonicalPath ?? join(skill.baseDirectory, 'SKILL.md'),
    baseDirectory: skill.baseDirectory,
    dev: skill.statIdentity ? skill.statIdentity.dev.toString() : '0',
    ino: skill.statIdentity ? skill.statIdentity.ino.toString() : '0',
    mtimeMs: skill.statIdentity?.mtimeMs ?? 0,
    size: skill.statIdentity ? Number(skill.statIdentity.size) : 0,
    contentHash: skill.contentHash ?? '',
    description: skill.description,
    trustGrade: skill.trustGrade ?? 'SAFE',
    userInvocable: skill.userInvocable,
    disableModelInvocation: skill.disableModelInvocation,
    bodyLines: skill.bodyLines ?? 0
  }
  if (skill.whenToUse !== undefined) entry.whenToUse = skill.whenToUse
  if (skill.whenNotToUse !== undefined) entry.whenNotToUse = skill.whenNotToUse
  if (skill.excludes !== undefined) entry.excludes = skill.excludes
  if (skill.domain !== undefined) entry.domain = skill.domain
  if (skill.tags !== undefined) entry.tags = skill.tags
  if (skill.lintWarnings !== undefined) entry.lintWarnings = skill.lintWarnings
  if (skill.collisions !== undefined) entry.collisions = skill.collisions
  return entry
}

/** Owns registered projects and resolves their roots for skill browsing. */
class Workspaces {
  private pendingImport?: { token: string; projectId: string; resources: SkillResource[] }
  private readonly dependencies: RequiredWorkspacesDependencies
  private readonly catalogStore: CatalogStore | undefined
  private document: JsonDocument<StoredWorkspaceCatalog> | undefined
  constructor(dependencies: WorkspacesDependencies = {}) {
    const { catalogStore, ...rest } = dependencies
    this.dependencies = { ...defaults, ...rest }
    this.catalogStore = catalogStore
  }
  async initialize(): Promise<void> {
    await mkdir(this.getDefaultWorkspacePath(), { recursive: true })
    const saved = await this.readCatalog()
    this.document = new JsonDocument(
      this.catalogPath,
      saved ?? {
        version: 1,
        defaultProjectId: 'default',
        projects: [
          {
            id: 'default',
            name: 'Default',
            rootPath: this.getDefaultWorkspacePath(),
            archivedAt: null
          }
        ]
      }
    )
    if (!saved) await this.document.update((catalog) => catalog)
  }
  getDefaultWorkspacePath(): string {
    return join(this.dependencies.getUserDataPath(), 'workspaces', 'default')
  }
  async listProjects(): Promise<WorkspaceProject[]> {
    const catalog = this.requireCatalog()
    const active = catalog.projects.filter(({ archivedAt }) => archivedAt === null)
    const availability = await Promise.all(
      active.map((project) => this.isDirectoryAvailable(project.rootPath))
    )
    return active.map((project, index) =>
      this.toWorkspaceProject(project, catalog, availability[index])
    )
  }
  getDefaultWorkspaceContext(): WorkspaceContext {
    return this.getProjectContext(this.requireCatalog().defaultProjectId)
  }
  getActiveProjectContext(projectId: string): WorkspaceContext {
    const project = this.requireActiveProject(projectId)
    return { kind: 'project', projectId: project.id, rootPath: project.rootPath }
  }
  async addProject(directoryPath: string): Promise<WorkspaceProject> {
    const rootPath = await this.resolveDirectory(directoryPath)
    const committed = await this.requireDocument().update((catalog) => {
      const existing = catalog.projects.find((project) => project.rootPath === rootPath)
      if (existing) existing.archivedAt = null
      else
        catalog.projects.push({
          id: this.dependencies.createId(),
          name: basename(rootPath),
          rootPath,
          archivedAt: null
        })
      return catalog
    })
    const project = committed.projects.find((candidate) => candidate.rootPath === rootPath)
    if (!project) throw new Error('Added project is unavailable.')
    return this.toWorkspaceProject(project, committed)
  }
  async setDefaultProject(projectId: string): Promise<WorkspaceProject> {
    const committed = await this.requireDocument().update((catalog) => {
      catalog.defaultProjectId = this.requireActiveProject(projectId, catalog).id
      return catalog
    })
    return this.toWorkspaceProject(this.requireActiveProject(projectId, committed), committed)
  }
  async renameProject(projectId: string, name: string): Promise<WorkspaceProject> {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('Project name is required.')
    const committed = await this.requireDocument().update((catalog) => {
      this.requireActiveProject(projectId, catalog).name = trimmed
      return catalog
    })
    return this.toWorkspaceProject(this.requireActiveProject(projectId, committed), committed)
  }
  async archiveProject(projectId: string): Promise<void> {
    await this.requireDocument().update((catalog) => {
      if (catalog.defaultProjectId === projectId)
        throw new Error('Choose another default project first.')
      this.requireActiveProject(projectId, catalog).archivedAt = this.dependencies.now()
      return catalog
    })
  }
  getProjectContext(projectId: string): WorkspaceContext {
    const project = this.getProject(projectId)
    if (!project) throw new Error('Project does not exist.')
    return { kind: 'project', projectId: project.id, rootPath: project.rootPath }
  }
  async skillCatalog(projectId: string): Promise<SkillCatalog> {
    const { rootPath } = this.getProjectContext(projectId)
    const snapshot = await createSkillSnapshot(
      rootPath,
      this.dependencies.getUserHome(),
      this.dependencies.skillPreferences(),
      { lazyBody: true }
    )
    this.syncSkillsToCatalog(projectId, snapshot)
    return skillCatalog(snapshot)
  }

  async skillSettingsCatalog(projectId: string): Promise<SkillCatalog> {
    const { rootPath } = this.getProjectContext(projectId)
    const snapshot = await createSkillSnapshot(
      rootPath,
      this.dependencies.getUserHome(),
      undefined,
      { lazyBody: true }
    )
    this.syncSkillsToCatalog(projectId, snapshot)
    return skillSettingsCatalog(snapshot)
  }

  async readSkillDocument(projectId: string, skillId: string): Promise<SkillDocument> {
    const { rootPath } = this.getProjectContext(projectId)
    const snapshot = await createSkillSnapshot(
      rootPath,
      this.dependencies.getUserHome(),
      undefined,
      { lazyBody: true }
    )
    return snapshot.loadDocument(skillId)
  }

  async listSkillSources(projectId?: string): Promise<SkillSourceInfo[]> {
    const userHome = this.dependencies.getUserHome()
    const counts = new Map<SkillSource, number>()
    let rootPath: string | undefined

    if (projectId !== undefined) {
      rootPath = this.getProjectContext(projectId).rootPath
      const catalog = await this.skillSettingsCatalog(projectId)
      for (const skill of catalog.skills) {
        counts.set(skill.source, (counts.get(skill.source) ?? 0) + 1)
      }
    } else {
      const nonexistentScope = join(this.dependencies.getUserDataPath(), '.empty-skill-scope')
      const snapshot = await createSkillSnapshot(nonexistentScope, userHome, undefined, {
        lazyBody: true
      })
      for (const skill of snapshot.skills) {
        counts.set(skill.source, (counts.get(skill.source) ?? 0) + 1)
      }
    }

    const descriptors =
      rootPath !== undefined
        ? SKILL_ROOTS
        : SKILL_ROOTS.filter((descriptor) => descriptor.scope === 'user')

    return Promise.all(
      descriptors.map(async (descriptor) => {
        const owner = descriptor.scope === 'project' ? (rootPath ?? userHome) : userHome
        const targetDir = resolve(owner, descriptor.directory)
        const exists = await checkContainedDirectoryExists(owner, targetDir)
        return {
          source: descriptor.source,
          scope: descriptor.scope,
          displayPath: descriptor.displayPath,
          exists,
          skillCount: counts.get(descriptor.source) ?? 0,
          writable: descriptor.writable
        }
      })
    )
  }

  async validateSkill(request: SkillValidateRequest): Promise<SkillValidationResult> {
    const { rootPath } = this.getProjectContext(request.projectId)
    const trimmedName = request.name.trim()
    const content = request.content

    const trust = gradeSkillTrust(content)
    const trustFindings: SkillTrustFinding[] = trust.findings.slice(0, 32).map((finding) => ({
      rule: finding.rule.slice(0, 64),
      severity: TRUST_SEVERITY_TO_GRADE[finding.severity],
      message: finding.message.slice(0, 512)
    }))

    const rawSafetyError = unsafeKnowledgeReason([trimmedName, content])
    const safetyError = rawSafetyError ? rawSafetyError.slice(0, 512) : undefined

    let parseError: string | undefined
    let normalizedName: string | undefined
    let lintWarnings: SkillLintWarning[] = []
    let collisions: SkillCollision[] = []
    let bodyLines = content.length === 0 ? 0 : content.split(/\r?\n/).length

    if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_DOCUMENT_BYTES) {
      parseError = `Skill text exceeds the ${Math.ceil(MAX_SKILL_DOCUMENT_BYTES / 1024)} KiB limit.`
    } else if (content.includes('\0')) {
      parseError = 'Skill text must not contain NUL bytes.'
    } else if (content.trim().length === 0) {
      parseError = 'SKILL.md content cannot be empty.'
    }

    const invalidRequestedName =
      trimmedName.length > 0 && !SkillNameSchema.safeParse(trimmedName).success

    if (!parseError) {
      try {
        const parsed = parseSkillDocument(content, trimmedName)
        bodyLines = parsed.bodyLines
        if (SkillNameSchema.safeParse(parsed.name).success) {
          normalizedName = parsed.name
        }
        const folderName = trimmedName || parsed.name
        lintWarnings = lintSkillDocument(parsed, { folderName })
          .slice(0, 64)
          .map((warning) => ({
            rule: warning.rule.slice(0, 64),
            severity: warning.severity,
            message: warning.message.slice(0, 512)
          }))

        const snapshot = await createSkillSnapshot(
          rootPath,
          this.dependencies.getUserHome(),
          undefined,
          { lazyBody: true }
        )
        const existing = snapshot.skills
          .filter((skill) => skill.id !== request.excludeSkillId)
          .map((skill) => ({
            id: skill.id,
            name: skill.name,
            description: skill.description,
            whenToUse: skill.whenToUse
          }))
        collisions = checkSkillCollisionAgainstCatalog(
          {
            id: `draft:${parsed.name}`,
            name: parsed.name,
            description: parsed.description,
            whenToUse: parsed.whenToUse
          },
          existing
        ).slice(0, 32)
      } catch (error) {
        parseError = (error instanceof Error ? error.message : 'Invalid SKILL.md format.').slice(
          0,
          512
        )
      }
    }

    if (!parseError && invalidRequestedName) {
      parseError =
        'Skill name must be 1-64 lowercase letters, digits, dots, underscores, or hyphens.'
    }

    if (!parseError && normalizedName && trimmedName && normalizedName !== trimmedName) {
      parseError = 'Match the skill name to the name in the SKILL.md frontmatter.'
    }
    const hasBlockingLint = lintWarnings.some((warning) => warning.severity === 'error')
    const valid = !parseError && !safetyError && trust.grade !== 'REJECT' && !hasBlockingLint

    const result: SkillValidationResult = {
      valid,
      trustGrade: trust.grade,
      trustFindings,
      lintWarnings,
      collisions,
      bodyLines
    }
    if (normalizedName !== undefined) result.normalizedName = normalizedName
    if (parseError !== undefined) result.parseError = parseError
    if (safetyError !== undefined) result.safetyError = safetyError
    return result
  }

  async saveSkill(request: SkillSaveRequest): Promise<SkillSaveResult> {
    if (request.source !== 'project-agents' && request.source !== 'user-agents') {
      throw new Error(
        'Skills can only be saved to Workspace (.agents/skills) or User (~/.agents/skills).'
      )
    }
    if (!SkillNameSchema.safeParse(request.name).success) {
      throw new Error(
        'Skill name must be 1-64 lowercase letters, digits, dots, underscores, or hyphens.'
      )
    }
    if (Buffer.byteLength(request.content, 'utf8') > MAX_SKILL_DOCUMENT_BYTES) {
      throw new Error(
        `Skill text exceeds the ${Math.ceil(MAX_SKILL_DOCUMENT_BYTES / 1024)} KiB limit.`
      )
    }
    if (request.content.includes('\0')) {
      throw new Error('Skill text must not contain NUL bytes.')
    }

    const { rootPath } = this.getProjectContext(request.projectId)
    const descriptor = SKILL_ROOTS.find((entry) => entry.source === request.source)
    if (!descriptor || !descriptor.writable) {
      throw new Error('Selected skill source is read-only.')
    }

    const userHome = this.dependencies.getUserHome()
    const owner = descriptor.scope === 'project' ? rootPath : userHome
    const canonicalOwner = await realpath(owner)
    if (!(await stat(canonicalOwner)).isDirectory()) {
      throw new Error('Skill root owner must be a directory.')
    }

    const skillsRoot = resolve(canonicalOwner, descriptor.directory)
    await verifyWritableRoot(canonicalOwner, skillsRoot)
    const validation = await this.validateSkill({
      projectId: request.projectId,
      name: request.name,
      content: request.content,
      excludeSkillId: request.previousSkillId
    })
    if (!validation.valid) throw new Error(formatValidationFailure(validation))

    const skillId = `${request.source}:${request.name}`
    const snapshot = await createSkillSnapshot(rootPath, userHome, undefined, {
      lazyBody: true,
      bypassCache: true
    })
    const previous = request.previousSkillId
      ? snapshot.skills.find(({ id }) => id === request.previousSkillId)
      : undefined
    if (request.previousSkillId && (!previous || previous.source !== request.source)) {
      throw new Error('The original skill is unavailable or read-only. Refresh the catalog.')
    }
    if (previous) {
      if (!isPathStrictlyInside(skillsRoot, previous.baseDirectory)) {
        throw new Error('Skill directory escapes its writable source.')
      }
      if (
        request.previousContent !== undefined &&
        (await snapshot.loadDocument(previous.id)).content !== request.previousContent
      ) {
        throw new Error('This skill changed on disk. Reopen it to edit the latest version.')
      }
    }

    const targetDir = previous
      ? previous.name === request.name
        ? previous.baseDirectory
        : join(dirname(previous.baseDirectory), request.name)
      : join(skillsRoot, request.name)
    const moving = previous && previous.baseDirectory !== targetDir
    const currentDir = previous?.baseDirectory ?? targetDir
    const currentFile = join(currentDir, 'SKILL.md')
    await assertAncestorsContained(skillsRoot, currentFile)
    const otherSkill = snapshot.skills.find(({ id }) => id === skillId)
    if (otherSkill && otherSkill.baseDirectory !== targetDir) {
      throw new Error('This skill name belongs to another folder. Choose a different name.')
    }
    const targetExists = await exists(targetDir)
    if (targetExists && (moving || request.importToken || request.copySkillId)) {
      throw new Error('The destination folder is in use. Choose a different skill name.')
    }
    if (targetExists && (await lstat(targetDir)).isSymbolicLink()) {
      throw new Error('The target folder is linked to another directory and is read-only.')
    }
    if (await exists(currentFile)) {
      if (!(await lstat(currentFile)).isFile()) {
        throw new Error('Target SKILL.md must be a regular file inside the skill directory.')
      }
      if (!request.overwrite && !previous) {
        throw new Error(`A skill named '${request.name}' already exists in this folder.`)
      }
    } else if (previous || targetExists) {
      throw new Error('The skill folder is occupied or changed on disk. Choose another name.')
    }

    const pending = this.pendingImport
    if (
      request.importToken &&
      (!pending ||
        pending.token !== request.importToken ||
        pending.projectId !== request.projectId ||
        previous)
    ) {
      throw new Error('Skill import expired. Select the source folder again.')
    }
    let resources = request.importToken ? pending?.resources : undefined
    if (request.copySkillId) {
      const source = snapshot.skills.find(({ id }) => id === request.copySkillId)
      if (
        !source ||
        previous ||
        request.importToken ||
        (await snapshot.loadDocument(source.id)).content !== request.previousContent
      ) {
        throw new Error('The source skill changed. Reopen it to copy the latest version.')
      }
      resources = await readSkillResources(source.baseDirectory)
    }

    await mkdir(skillsRoot, { recursive: true })
    await verifyWritableRoot(canonicalOwner, skillsRoot)
    if (!previous && !targetExists) {
      // Publish the complete folder only after every supporting file has been written.
      const staging = join(skillsRoot, `.import-${randomUUID()}`)
      await mkdir(staging, { mode: 0o700 })
      try {
        if (resources) {
          for (const resource of resources) {
            const target = join(staging, resource.path)
            if (!isPathStrictlyInside(staging, target)) throw new Error('Invalid skill resource.')
            await mkdir(dirname(target), { recursive: true })
            await writeFile(target, resource.data, {
              flag: 'wx',
              mode: resource.executable ? 0o700 : 0o600
            })
          }
        }
        await writeFile(join(staging, 'SKILL.md'), request.content, { flag: 'wx', mode: 0o600 })
        await rename(staging, targetDir)
        if (request.importToken && this.pendingImport === pending) this.pendingImport = undefined
      } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined)
        throw error
      }
    } else {
      const tempName = `.SKILL.md.tmp-${randomUUID()}`
      const original = await realpath(currentDir)
      if (!isPathStrictlyInside(skillsRoot, original) || relative(original, currentDir) !== '') {
        throw new Error('Skill directory escapes its writable source.')
      }
      await writeFile(join(currentDir, tempName), request.content, { flag: 'wx', mode: 0o600 })
      let moved = false
      try {
        if (moving) {
          await rename(currentDir, targetDir)
          moved = true
        }
        await rename(join(targetDir, tempName), join(targetDir, 'SKILL.md'))
      } catch (error) {
        await rm(join(moved ? targetDir : currentDir, tempName), { force: true }).catch(
          () => undefined
        )
        if (moved) await rename(targetDir, currentDir)
        throw error
      }
    }

    clearSkillSnapshotCache()
    return {
      skillId,
      trustGrade: validation.trustGrade,
      lintWarnings: validation.lintWarnings,
      collisions: validation.collisions
    }
  }

  async deleteSkill(request: SkillDeleteRequest): Promise<void> {
    const { rootPath } = this.getProjectContext(request.projectId)
    const userHome = this.dependencies.getUserHome()
    const snapshot = await createSkillSnapshot(rootPath, userHome, undefined, {
      lazyBody: true,
      bypassCache: true
    })
    const skill = snapshot.skills.find(({ id }) => id === request.skillId)
    if (!skill) {
      throw new Error('Skill not found. Refresh the catalog and try again.')
    }
    const descriptor = SKILL_ROOTS.find((entry) => entry.source === skill.source)
    if (!descriptor?.writable) {
      throw new Error('This skill source is read-only. You can disable the skill in Settings.')
    }

    const owner = descriptor.scope === 'project' ? rootPath : userHome
    const canonicalOwner = await realpath(owner)
    await verifyWritableRoot(canonicalOwner, resolve(canonicalOwner, descriptor.directory))
    const canonicalRoot = await realpath(resolve(canonicalOwner, descriptor.directory))
    if (!isPathStrictlyInside(canonicalOwner, canonicalRoot)) {
      throw new Error('Skill source root escapes its owner directory.')
    }

    const canonicalDir = await realpath(skill.baseDirectory)
    if (!isPathStrictlyInside(canonicalRoot, canonicalDir)) {
      throw new Error('Skill directory escapes its source root.')
    }

    const skillMdStat = await lstat(join(canonicalDir, 'SKILL.md'))
    if (!skillMdStat.isFile()) {
      throw new Error('Skill directory does not contain a regular SKILL.md file.')
    }

    await rm(join(canonicalDir, 'SKILL.md'))
    // An empty folder is safe to remove. Never delete sibling scripts or references.
    await rmdir(canonicalDir).catch(() => undefined)
    clearSkillSnapshotCache()
  }

  async resolveSkillOpenPath(
    request: SkillOpenFolderRequest
  ): Promise<{ path: string; isFile: boolean }> {
    const { rootPath } = this.getProjectContext(request.projectId)
    const userHome = this.dependencies.getUserHome()

    if (request.source) {
      const descriptor = SKILL_ROOTS.find((entry) => entry.source === request.source)
      if (!descriptor) {
        throw new Error('Unknown skill source.')
      }
      const owner = descriptor.scope === 'project' ? rootPath : userHome
      const canonicalOwner = await realpath(owner)
      if (!(await stat(canonicalOwner)).isDirectory()) {
        throw new Error('Skill root owner must be a directory.')
      }
      const lexicalDir = resolve(canonicalOwner, descriptor.directory)
      await assertAncestorsContained(canonicalOwner, lexicalDir)
      if (request.createIfMissing && descriptor.writable) {
        await verifyWritableRoot(canonicalOwner, lexicalDir)
        await mkdir(lexicalDir, { recursive: true })
      }
      let canonicalDir: string
      try {
        canonicalDir = await realpath(lexicalDir)
      } catch (error) {
        if (error instanceof Error && isEnoentError(error)) {
          throw new Error(`Skill folder "${descriptor.displayPath}" does not exist yet.`)
        }
        throw error
      }
      if (!isPathStrictlyInside(canonicalOwner, canonicalDir)) {
        throw new Error('Skill folder escapes its allowed root directory.')
      }
      if (!(await stat(canonicalDir)).isDirectory()) {
        throw new Error(`Skill path "${descriptor.displayPath}" is not a directory.`)
      }
      return { path: canonicalDir, isFile: false }
    }

    if (request.skillId) {
      const snapshot = await createSkillSnapshot(rootPath, userHome, undefined, { lazyBody: true })
      const skill = snapshot.skills.find(({ id }) => id === request.skillId)
      if (!skill) {
        throw new Error('Skill not found. Refresh the catalog and try again.')
      }
      const descriptor = SKILL_ROOTS.find((entry) => entry.source === skill.source)
      if (!descriptor) {
        throw new Error('Unknown skill source.')
      }
      const owner = descriptor.scope === 'project' ? rootPath : userHome
      const canonicalOwner = await realpath(owner)
      const canonicalRoot = await realpath(resolve(canonicalOwner, descriptor.directory))
      if (!isPathStrictlyInside(canonicalOwner, canonicalRoot)) {
        throw new Error('Skill source root escapes its owner directory.')
      }
      const canonicalDir = await realpath(skill.baseDirectory)
      if (!isPathStrictlyInside(canonicalRoot, canonicalDir)) {
        throw new Error('Skill directory escapes its source root.')
      }
      const canonicalSkillMd = await realpath(skill.canonicalPath ?? join(canonicalDir, 'SKILL.md'))
      if (
        !isPathStrictlyInside(canonicalDir, canonicalSkillMd) ||
        !(await stat(canonicalSkillMd)).isFile()
      ) {
        throw new Error('Skill document escapes its skill directory.')
      }
      return { path: canonicalSkillMd, isFile: true }
    }

    throw new Error('Specify either a skill source or a skill ID.')
  }

  async previewSkillImport(projectId: string, sourcePath: string): Promise<SkillImportPreview> {
    this.getProjectContext(projectId)
    const canonicalSource = await realpath(sourcePath)
    const sourceStat = await stat(canonicalSource)

    let canonicalFile: string
    let rawFallbackName: string
    if (sourceStat.isDirectory()) {
      const candidateFile = join(canonicalSource, 'SKILL.md')
      try {
        canonicalFile = await realpath(candidateFile)
      } catch (error) {
        if (error instanceof Error && isEnoentError(error)) {
          throw new Error('Selected folder does not contain a SKILL.md file.')
        }
        throw error
      }
      if (!isPathStrictlyInside(canonicalSource, canonicalFile)) {
        throw new Error('SKILL.md inside the selected folder escapes the folder boundary.')
      }
      if ((await lstat(candidateFile)).isSymbolicLink()) {
        throw new Error('Select a folder containing a regular SKILL.md file instead of a link.')
      }
      rawFallbackName = basename(canonicalSource)
    } else if (sourceStat.isFile()) {
      if (!canonicalSource.toLowerCase().endsWith('.md')) {
        throw new Error('Select a skill folder containing SKILL.md or a Markdown (.md) file.')
      }
      canonicalFile = canonicalSource
      const fileBase = basename(canonicalSource)
      rawFallbackName =
        fileBase.toLowerCase() === 'skill.md'
          ? basename(dirname(canonicalSource))
          : fileBase.replace(/\.md$/i, '')
    } else {
      throw new Error('Selected path must be a regular Markdown file or skill directory.')
    }

    const content = await readBoundedUtf8File(canonicalFile, MAX_SKILL_DOCUMENT_BYTES)
    const derivedName = deriveFallbackSkillName(rawFallbackName)
    let name = derivedName
    let body = content
    try {
      const parsed = parseSkillDocument(content, derivedName)
      name = parsed.name
      body = parsed.body
    } catch {
      // Preserve derived name and full content so validateSkill surfaces the exact parse error.
    }

    const validation = await this.validateSkill({ projectId, name, content })
    const resources = sourceStat.isDirectory() ? await readSkillResources(canonicalSource) : []
    const preview: NonNullable<SkillImportPreview> = {
      name: validation.normalizedName ?? name,
      content,
      body,
      validation
    }
    this.pendingImport = undefined
    if (resources.length) {
      const token = randomUUID()
      this.pendingImport = { token, projectId, resources }
      preview.importToken = token
      preview.resourceCount = resources.length
    }
    return preview
  }

  async listFiles(
    projectId: string,
    options?: ListWorkspaceFilesOptions
  ): Promise<WorkspaceFileTree> {
    const { projectId: resolvedProjectId, rootPath } = this.getProjectContext(projectId)
    const result = await listWorkspaceFiles(rootPath, options)
    return { projectId: resolvedProjectId, ...result }
  }

  async readFilePreview(projectId: string, relativePath: string): Promise<WorkspaceFilePreview> {
    const { rootPath } = this.getProjectContext(projectId)
    return readWorkspaceFilePreview(rootPath, relativePath)
  }

  async gitChanges(projectId: string): Promise<WorkspaceGitChanges> {
    const { projectId: resolvedProjectId, rootPath } = this.getProjectContext(projectId)
    const result = await getWorkspaceGitChanges(rootPath)
    return { projectId: resolvedProjectId, ...result }
  }

  async gitFileDiff(projectId: string, relativePath: string): Promise<WorkspaceGitFileDiff> {
    const { rootPath } = this.getProjectContext(projectId)
    return getWorkspaceGitFileDiff(rootPath, relativePath)
  }

  async resolveOpenTarget(projectId: string, relativePath?: string): Promise<WorkspaceOpenTarget> {
    const { rootPath } = this.getProjectContext(projectId)
    if (relativePath === undefined) {
      const realRoot = await realpath(rootPath)
      const rootStat = await stat(realRoot)
      if (!rootStat.isDirectory()) {
        throw new Error('Workspace root must be a directory.')
      }
      return { rootPath: realRoot, targetPath: realRoot, isFile: false }
    }
    const contained = await resolveContainedPath(rootPath, relativePath, { allowMissing: false })
    const targetStat = await stat(contained.targetPath)
    if (!targetStat.isFile() && !targetStat.isDirectory()) {
      throw new Error('Workspace target must be a file or directory.')
    }
    return {
      rootPath: contained.realRoot,
      targetPath: contained.targetPath,
      isFile: targetStat.isFile()
    }
  }

  private syncSkillsToCatalog(
    projectId: string,
    snapshot: Awaited<ReturnType<typeof createSkillSnapshot>>
  ): void {
    if (!this.catalogStore) return
    this.catalogStore.syncSkills(
      projectId,
      snapshot.skills.map(toStoredSkillEntry),
      this.dependencies.now()
    )
  }

  private async resolveDirectory(directoryPath: string): Promise<string> {
    const resolved = await realpath(directoryPath)
    if (!(await stat(resolved)).isDirectory()) throw new Error('Project path must be a directory.')
    return resolved
  }
  private getProject(projectId: string): StoredWorkspaceProject | undefined {
    return this.requireCatalog().projects.find(({ id }) => id === projectId)
  }
  private requireActiveProject(
    projectId: string,
    catalog = this.requireCatalog()
  ): StoredWorkspaceProject {
    const project = catalog.projects.find(({ id }) => id === projectId)
    if (!project || project.archivedAt !== null) throw new Error('Project is unavailable.')
    return project
  }
  private requireCatalog(): StoredWorkspaceCatalog {
    return this.requireDocument().value
  }
  private requireDocument(): JsonDocument<StoredWorkspaceCatalog> {
    if (!this.document) throw new Error('Workspace service is not initialized.')
    return this.document
  }
  private async isDirectoryAvailable(rootPath: string): Promise<boolean> {
    try {
      return (await stat(rootPath)).isDirectory()
    } catch {
      return false
    }
  }
  private toWorkspaceProject(
    project: StoredWorkspaceProject,
    catalog = this.requireCatalog(),
    available = true
  ): WorkspaceProject {
    return {
      id: project.id,
      name: project.name,
      rootPath: project.rootPath,
      isDefault: project.id === catalog.defaultProjectId,
      available
    }
  }
  private async readCatalog(): Promise<StoredWorkspaceCatalog | undefined> {
    try {
      const parsed = StoredWorkspaceCatalogSchema.safeParse(
        JSON.parse(await readFile(this.catalogPath, 'utf8'))
      )
      return parsed.success ? parsed.data : undefined
    } catch {
      return undefined
    }
  }
  private get catalogPath(): string {
    return join(this.dependencies.getUserDataPath(), 'workspace-projects.json')
  }
}

export type { WorkspaceOpenTarget, WorkspacesDependencies }
export { Workspaces }
