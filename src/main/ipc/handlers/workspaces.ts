import {
  detectExternalApps,
  type OpenExternalAppInput,
  openInExternalApp
} from '@main/desktop/external-apps'
import { IpcError } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import { shell } from 'electron'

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
  'externalApps' | 'openPath' | 'pickDirectory' | 'showItemInFolder'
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
      if (!workspace.listFiles) {
        throw new IpcError('UNAVAILABLE', 'Workspace file listing is unavailable.')
      }
      const { projectId, ...filters } = request
      return filters.query || filters.paths
        ? workspace.listFiles(projectId, filters)
        : workspace.listFiles(projectId)
    },
    [IpcChannel.Workspaces_ReadFilePreview]: ({ projectId, relativePath }) => {
      if (!workspace.readFilePreview) {
        throw new IpcError('UNAVAILABLE', 'Workspace file preview is unavailable.')
      }
      return workspace.readFilePreview(projectId, relativePath)
    },
    [IpcChannel.Workspaces_GitChanges]: (projectId) => {
      if (!workspace.gitChanges) {
        throw new IpcError('UNAVAILABLE', 'Workspace git changes are unavailable.')
      }
      return workspace.gitChanges(projectId)
    },
    [IpcChannel.Workspaces_GitFileDiff]: ({ projectId, relativePath }) => {
      if (!workspace.gitFileDiff) {
        throw new IpcError('UNAVAILABLE', 'Workspace git diff is unavailable.')
      }
      return workspace.gitFileDiff(projectId, relativePath)
    },
    [IpcChannel.Workspaces_ListExternalApps]: async () => {
      const apps = dependencies.externalApps
        ? await dependencies.externalApps.list()
        : await detectExternalApps()
      return { apps: [...apps] }
    },
    [IpcChannel.Workspaces_OpenExternal]: async ({ projectId, appId, relativePath }) => {
      if (!workspace.resolveOpenTarget) {
        throw new IpcError('UNAVAILABLE', 'Workspace external launch is unavailable.')
      }
      const target = await workspace.resolveOpenTarget(projectId, relativePath)
      const launchInput: OpenExternalAppInput = {
        rootPath: target.rootPath,
        targetPath: target.targetPath,
        isFile: target.isFile,
        appId
      }
      if (dependencies.externalApps) {
        await dependencies.externalApps.open(launchInput)
        return
      }
      await openInExternalApp(launchInput, {
        openPath: dependencies.openPath,
        showItemInFolder:
          dependencies.showItemInFolder ?? ((fullPath) => shell.showItemInFolder(fullPath))
      })
    }
  }
}

export { createWorkspaceHandlers }
