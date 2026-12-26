import { IpcError } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import { type BrowserWindow, dialog } from 'electron'

import type { DomainHandlers, IpcDependencies, IpcServices } from './types'

type SkillChannel =
  | IpcChannel.Skills_List
  | IpcChannel.Skills_ReadDocument
  | IpcChannel.Skills_ListSources
  | IpcChannel.Skills_Validate
  | IpcChannel.Skills_Save
  | IpcChannel.Skills_Delete
  | IpcChannel.Skills_OpenFolder
  | IpcChannel.Skills_ImportFromDialog

type SkillHandlerDependencies = Pick<
  IpcDependencies,
  'openPath' | 'pickSkillImportSource' | 'showItemInFolder'
>

function createSkillHandlers(
  { workspace }: Pick<IpcServices, 'workspace'>,
  dependencies: SkillHandlerDependencies
): DomainHandlers<SkillChannel> {
  return {
    [IpcChannel.Skills_List]: async ({ projectId }) => {
      if (!projectId) return { skills: [], diagnostics: [] }
      return workspace.skillSettingsCatalog(projectId)
    },
    [IpcChannel.Skills_ReadDocument]: async ({ projectId, skillId }) =>
      workspace.readSkillDocument(projectId, skillId),
    [IpcChannel.Skills_ListSources]: async ({ projectId }) => {
      if (!workspace.listSkillSources) return []
      return workspace.listSkillSources(projectId)
    },
    [IpcChannel.Skills_Validate]: async (request) => {
      if (!workspace.validateSkill) {
        throw new IpcError('UNAVAILABLE', 'Skill validation is unavailable.')
      }
      return workspace.validateSkill(request)
    },
    [IpcChannel.Skills_Save]: async (request) => {
      if (!workspace.saveSkill) {
        throw new IpcError('UNAVAILABLE', 'Saving skills is unavailable.')
      }
      return workspace.saveSkill(request)
    },
    [IpcChannel.Skills_Delete]: async (request) => {
      if (!workspace.deleteSkill) {
        throw new IpcError('UNAVAILABLE', 'Deleting skills is unavailable.')
      }
      await workspace.deleteSkill(request)
    },
    [IpcChannel.Skills_OpenFolder]: async (request) => {
      if (!workspace.resolveSkillOpenPath) {
        throw new IpcError('UNAVAILABLE', 'Opening skill folders is unavailable.')
      }
      const target = await workspace.resolveSkillOpenPath(request)
      if (target.isFile && dependencies.showItemInFolder) {
        dependencies.showItemInFolder(target.path)
        return
      }
      const openError = await dependencies.openPath(target.path)
      if (openError) throw new Error(openError)
    },
    [IpcChannel.Skills_ImportFromDialog]: async ({ projectId, kind }, { window }) => {
      if (!workspace.previewSkillImport) {
        throw new IpcError('UNAVAILABLE', 'Skill import is unavailable.')
      }
      const picker =
        dependencies.pickSkillImportSource ??
        (async (win: BrowserWindow) => {
          const result = await dialog.showOpenDialog(win, {
            title: 'Import skill folder or SKILL.md',
            properties: kind === 'folder' ? ['openDirectory'] : ['openFile'],
            filters: [{ name: 'Skill Markdown', extensions: ['md'] }]
          })
          return result.canceled ? undefined : result.filePaths[0]
        })
      const selectedPath = await picker(window)
      if (!selectedPath) return null
      return workspace.previewSkillImport(projectId, selectedPath)
    }
  }
}

export { createSkillHandlers }
