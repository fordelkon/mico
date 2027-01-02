import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { JsonDocument } from '@main/data/atomic-json'
import type { CatalogStore } from '@main/data/catalog'
import type { SkillCatalog, SkillDocument } from '@mico/protocol/schemas'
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
import * as z from 'zod'

import {
  getWorkspaceGitChanges,
  getWorkspaceGitFileDiff,
  type ListWorkspaceFilesOptions,
  listWorkspaceFiles,
  readWorkspaceFilePreview
} from './inspector'
import { resolveContainedPath } from './paths'
import { WorkspaceSkillManager } from './skills/manager'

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
  getUserDataPath: () => string
  skillPreferences?: () => SkillSettings
  createId?: () => string
  getUserHome?: () => string
  now?: () => number
  catalogStore?: CatalogStore
}
type RequiredWorkspacesDependencies = Required<Omit<WorkspacesDependencies, 'catalogStore'>>
type DefaultWorkspacesDependencies = Omit<RequiredWorkspacesDependencies, 'getUserDataPath'>

const PersistedWorkspaceProjectSchema = WorkspaceProjectSchema.extend({
  archivedAt: z.number().int().nonnegative().nullable()
}).omit({ isDefault: true, available: true })
const StoredWorkspaceCatalogSchema = z.object({
  defaultProjectId: z.string().trim().min(1),
  projects: z.array(PersistedWorkspaceProjectSchema),
  version: z.literal(1)
})
const defaults: DefaultWorkspacesDependencies = {
  skillPreferences: () => ({
    trustPolicy: 'reject-only',
    disabledSources: [],
    disabledSkills: [],
    favorites: []
  }),
  createId: randomUUID,
  getUserHome: homedir,
  now: Date.now
}

/** Owns registered projects and resolves their roots for skill browsing and inspection. */
class Workspaces {
  private readonly dependencies: RequiredWorkspacesDependencies
  private readonly skills: WorkspaceSkillManager
  private document: JsonDocument<StoredWorkspaceCatalog> | undefined

  constructor(dependencies: WorkspacesDependencies) {
    const { catalogStore } = dependencies
    this.dependencies = {
      getUserDataPath: dependencies.getUserDataPath,
      skillPreferences: dependencies.skillPreferences ?? defaults.skillPreferences,
      createId: dependencies.createId ?? defaults.createId,
      getUserHome: dependencies.getUserHome ?? defaults.getUserHome,
      now: dependencies.now ?? defaults.now
    }
    this.skills = new WorkspaceSkillManager({
      skillPreferences: () => this.dependencies.skillPreferences(),
      getUserDataPath: () => this.dependencies.getUserDataPath(),
      getUserHome: () => this.dependencies.getUserHome(),
      now: () => this.dependencies.now(),
      catalogStore
    })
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
    return this.skills.skillCatalog(projectId, rootPath)
  }

  async skillSettingsCatalog(projectId: string): Promise<SkillCatalog> {
    const { rootPath } = this.getProjectContext(projectId)
    return this.skills.skillSettingsCatalog(projectId, rootPath)
  }

  async readSkillDocument(projectId: string, skillId: string): Promise<SkillDocument> {
    const { rootPath } = this.getProjectContext(projectId)
    return this.skills.readSkillDocument(rootPath, skillId)
  }

  async listSkillSources(projectId?: string): Promise<SkillSourceInfo[]> {
    const rootPath =
      projectId !== undefined ? this.getProjectContext(projectId).rootPath : undefined
    return this.skills.listSkillSources(projectId, rootPath)
  }

  async validateSkill(request: SkillValidateRequest): Promise<SkillValidationResult> {
    const { rootPath } = this.getProjectContext(request.projectId)
    return this.skills.validateSkill(request, rootPath)
  }

  async saveSkill(request: SkillSaveRequest): Promise<SkillSaveResult> {
    const { rootPath } = this.getProjectContext(request.projectId)
    return this.skills.saveSkill(request, rootPath)
  }

  async deleteSkill(request: SkillDeleteRequest): Promise<void> {
    const { rootPath } = this.getProjectContext(request.projectId)
    return this.skills.deleteSkill(request, rootPath)
  }

  async resolveSkillOpenPath(
    request: SkillOpenFolderRequest
  ): Promise<{ path: string; isFile: boolean }> {
    const { rootPath } = this.getProjectContext(request.projectId)
    return this.skills.resolveSkillOpenPath(request, rootPath)
  }

  async previewSkillImport(projectId: string, sourcePath: string): Promise<SkillImportPreview> {
    const { rootPath } = this.getProjectContext(projectId)
    return this.skills.previewSkillImport(projectId, rootPath, sourcePath)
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
