import { randomUUID } from 'node:crypto'
import { lstat, mkdir, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import type { CatalogStore } from '@main/data/catalog'
import {
  clearSkillSnapshotCache,
  createSkillSnapshot,
  MAX_SKILL_DOCUMENT_BYTES,
  SKILL_ROOTS,
  skillCatalog,
  skillSettingsCatalog
} from '@mico/agent-runtime'
import {
  type SkillCatalog,
  type SkillDocument,
  SkillNameSchema,
  type SkillSource
} from '@mico/protocol/schemas'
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
import { isPathStrictlyInside } from './inspector/path-containment'
import {
  assertAncestorsContained,
  checkContainedDirectoryExists,
  isEnoentError,
  pathExists,
  readSkillResources,
  toStoredSkillEntry,
  verifyWritableRoot
} from './skill-fs'
import {
  type PendingSkillImport,
  formatSkillValidationFailure,
  previewWorkspaceSkillImport,
  validateWorkspaceSkill
} from './skill-importer'

export interface WorkspaceSkillManagerDeps {
  skillPreferences: () => SkillSettings
  getUserDataPath: () => string
  getUserHome: () => string
  now: () => number
  catalogStore: CatalogStore | undefined
}

const MAX_CACHED_SKILL_SYNC_PROJECTS = 64

export class WorkspaceSkillManager {
  private pendingImport?: PendingSkillImport
  private readonly deps: WorkspaceSkillManagerDeps
  private readonly lastSyncedFingerprints = new Map<string, string>()

  constructor(deps: WorkspaceSkillManagerDeps) {
    this.deps = deps
  }

  async skillCatalog(projectId: string, rootPath: string): Promise<SkillCatalog> {
    const snapshot = await createSkillSnapshot(
      rootPath,
      this.deps.getUserHome(),
      this.deps.skillPreferences(),
      { lazyBody: true }
    )
    this.syncSkillsToCatalog(projectId, snapshot)
    return skillCatalog(snapshot)
  }

  async skillSettingsCatalog(projectId: string, rootPath: string): Promise<SkillCatalog> {
    const snapshot = await createSkillSnapshot(rootPath, this.deps.getUserHome(), undefined, {
      lazyBody: true
    })
    this.syncSkillsToCatalog(projectId, snapshot)
    return skillSettingsCatalog(snapshot)
  }

  async readSkillDocument(rootPath: string, skillId: string): Promise<SkillDocument> {
    const snapshot = await createSkillSnapshot(rootPath, this.deps.getUserHome(), undefined, {
      lazyBody: true
    })
    return snapshot.loadDocument(skillId)
  }

  async listSkillSources(projectId?: string, rootPath?: string): Promise<SkillSourceInfo[]> {
    const userHome = this.deps.getUserHome()
    const counts = new Map<SkillSource, number>()

    if (projectId !== undefined && rootPath !== undefined) {
      const catalog = await this.skillSettingsCatalog(projectId, rootPath)
      for (const skill of catalog.skills) {
        counts.set(skill.source, (counts.get(skill.source) ?? 0) + 1)
      }
    } else {
      const nonexistentScope = join(this.deps.getUserDataPath(), '.empty-skill-scope')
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
        const dirExists = await checkContainedDirectoryExists(owner, targetDir)
        return {
          source: descriptor.source,
          scope: descriptor.scope,
          displayPath: descriptor.displayPath,
          exists: dirExists,
          skillCount: counts.get(descriptor.source) ?? 0,
          writable: descriptor.writable
        }
      })
    )
  }

  validateSkill(request: SkillValidateRequest, rootPath: string): Promise<SkillValidationResult> {
    return validateWorkspaceSkill(request, rootPath, this.deps.getUserHome())
  }

  async saveSkill(request: SkillSaveRequest, rootPath: string): Promise<SkillSaveResult> {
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

    const descriptor = SKILL_ROOTS.find((entry) => entry.source === request.source)
    if (!descriptor || !descriptor.writable) {
      throw new Error('Selected skill source is read-only.')
    }

    const userHome = this.deps.getUserHome()
    const owner = descriptor.scope === 'project' ? rootPath : userHome
    const canonicalOwner = await realpath(owner)
    if (!(await stat(canonicalOwner)).isDirectory()) {
      throw new Error('Skill root owner must be a directory.')
    }

    const skillsRoot = resolve(canonicalOwner, descriptor.directory)
    await verifyWritableRoot(canonicalOwner, skillsRoot)
    const validation = await this.validateSkill(
      {
        projectId: request.projectId,
        name: request.name,
        content: request.content,
        excludeSkillId: request.previousSkillId
      },
      rootPath
    )
    if (!validation.valid) throw new Error(formatSkillValidationFailure(validation))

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
    const targetExists = await pathExists(targetDir)
    if (targetExists && (moving || request.importToken || request.copySkillId)) {
      throw new Error('The destination folder is in use. Choose a different skill name.')
    }
    if (targetExists && (await lstat(targetDir)).isSymbolicLink()) {
      throw new Error('The target folder is linked to another directory and is read-only.')
    }
    if (await pathExists(currentFile)) {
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
    this.lastSyncedFingerprints.delete(request.projectId)
    return {
      skillId,
      trustGrade: validation.trustGrade,
      lintWarnings: validation.lintWarnings,
      collisions: validation.collisions
    }
  }

  async deleteSkill(request: SkillDeleteRequest, rootPath: string): Promise<void> {
    const userHome = this.deps.getUserHome()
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
    this.lastSyncedFingerprints.clear()
  }

  async resolveSkillOpenPath(
    request: SkillOpenFolderRequest,
    rootPath: string
  ): Promise<{ path: string; isFile: boolean }> {
    const userHome = this.deps.getUserHome()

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

  async previewSkillImport(
    projectId: string,
    rootPath: string,
    sourcePath: string
  ): Promise<SkillImportPreview> {
    const result = await previewWorkspaceSkillImport(
      projectId,
      rootPath,
      this.deps.getUserHome(),
      sourcePath
    )
    this.pendingImport = result.pendingImport
    return result.preview
  }

  private syncSkillsToCatalog(
    projectId: string,
    snapshot: Awaited<ReturnType<typeof createSkillSnapshot>>
  ): void {
    if (!this.deps.catalogStore) return
    const entries = snapshot.skills.map(toStoredSkillEntry)
    const fingerprint = entries
      .map(
        (entry) =>
          `${entry.skillId}\0${entry.contentHash}\0${entry.mtimeMs}\0${entry.size}\0${entry.trustGrade}\0${entry.userInvocable ? 1 : 0}\0${entry.disableModelInvocation ? 1 : 0}`
      )
      .join('\n')
    if (this.lastSyncedFingerprints.get(projectId) === fingerprint) return
    this.deps.catalogStore.syncSkills(projectId, entries, this.deps.now())
    this.lastSyncedFingerprints.delete(projectId)
    if (this.lastSyncedFingerprints.size >= MAX_CACHED_SKILL_SYNC_PROJECTS) {
      const oldest = this.lastSyncedFingerprints.keys().next().value
      if (oldest !== undefined) this.lastSyncedFingerprints.delete(oldest)
    }
    this.lastSyncedFingerprints.set(projectId, fingerprint)
  }
}
