import { IpcChannel } from '@shared/IpcChannel'

import type { DomainHandlers, IpcDependencies, IpcServices } from './types'

type WorkspaceChannel =
  | IpcChannel.Workspaces_List
  | IpcChannel.Workspaces_AddFromDialog
  | IpcChannel.Workspaces_SetDefault
  | IpcChannel.Workspaces_Rename
  | IpcChannel.Workspaces_Reveal
  | IpcChannel.Workspaces_Archive
  | IpcChannel.Workspaces_ListFiles
  | IpcChannel.Workspaces_ReadFilePreview
  | IpcChannel.Workspaces_GitChanges
  | IpcChannel.Workspaces_GitFileDiff
  | IpcChannel.Workspaces_ListExternalApps
  | IpcChannel.Workspaces_OpenExternal

type WorkspaceHandlerDependencies = Pick<
  IpcDependencies,
  'externalApps' | 'openPath' | 'pickDirectory'
>

function createWorkspaceHandlers(
  { workspace }: Pick<IpcServices, 'workspace'>,
  dependencies: WorkspaceHandlerDependencies
): DomainHandlers<WorkspaceChannel> {
  return {
    [IpcChannel.Workspaces_List]: () => workspace.listProjects(),
    [IpcChannel.Workspaces_AddFromDialog]: (_input, { window }) =>
      dependencies
        .pickDirectory(window)
        .then((directoryPath) => (directoryPath ? workspace.addProject(directoryPath) : undefined)),
    [IpcChannel.Workspaces_SetDefault]: (projectId) => workspace.setDefaultProject(projectId),
    [IpcChannel.Workspaces_Rename]: ({ projectId, name }) =>
      workspace.renameProject(projectId, name),
    [IpcChannel.Workspaces_Reveal]: async (projectId) => {
      const error = await dependencies.openPath(
        workspace.getActiveProjectContext(projectId).rootPath
      )
      if (error) throw new Error('Unable to open workspace folder')
    },
    [IpcChannel.Workspaces_Archive]: (projectId) => workspace.archiveProject(projectId),
    [IpcChannel.Workspaces_ListFiles]: (request) => {
      const { projectId, ...filters } = request
      return filters.query || filters.paths
        ? workspace.listFiles(projectId, filters)
        : workspace.listFiles(projectId)
    },
    [IpcChannel.Workspaces_ReadFilePreview]: ({ projectId, relativePath }) =>
      workspace.readFilePreview(projectId, relativePath),
    [IpcChannel.Workspaces_GitChanges]: (projectId) => workspace.gitChanges(projectId),
    [IpcChannel.Workspaces_GitFileDiff]: ({ projectId, relativePath }) =>
      workspace.gitFileDiff(projectId, relativePath),
    [IpcChannel.Workspaces_ListExternalApps]: async () => ({
      apps: [...(await dependencies.externalApps.list())]
    }),
    [IpcChannel.Workspaces_OpenExternal]: async ({ projectId, appId, relativePath }) => {
      const target = await workspace.resolveOpenTarget(projectId, relativePath)
      await dependencies.externalApps.open({
        rootPath: target.rootPath,
        targetPath: target.targetPath,
        isFile: target.isFile,
        appId
      })
    }
  }
}

export { createWorkspaceHandlers }
