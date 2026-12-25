import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { JsonDocument } from '@main/data/atomic-json'
import type { CatalogStore, StoredSkillEntry } from '@main/data/catalog'
import { createSkillSnapshot, skillCatalog, skillSettingsCatalog } from '@mico/coding-agent'
import type { SkillCatalog, SkillDocument } from '@mico/coding-agent/contracts'

import { WorkspaceProjectSchema } from '@shared/data/schemas/workspace'
import type { SkillSettings } from '@shared/ipc/schemas/skill-settings'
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
  now: Date.now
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
      undefined,
      this.dependencies.skillPreferences(),
      { lazyBody: true }
    )
    this.syncSkillsToCatalog(projectId, snapshot)
    return skillCatalog(snapshot)
  }

  async skillSettingsCatalog(projectId: string): Promise<SkillCatalog> {
    const { rootPath } = this.getProjectContext(projectId)
    const snapshot = await createSkillSnapshot(rootPath, undefined, undefined, { lazyBody: true })
    this.syncSkillsToCatalog(projectId, snapshot)
    return skillSettingsCatalog(snapshot)
  }

  async readSkillDocument(projectId: string, skillId: string): Promise<SkillDocument> {
    const { rootPath } = this.getProjectContext(projectId)
    return (await createSkillSnapshot(rootPath)).readDocument(skillId)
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
