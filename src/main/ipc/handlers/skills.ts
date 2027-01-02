import { IpcChannel } from '@shared/IpcChannel'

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
    [IpcChannel.Skills_ListSources]: async ({ projectId }) => workspace.listSkillSources(projectId),
    [IpcChannel.Skills_Validate]: async (request) => workspace.validateSkill(request),
    [IpcChannel.Skills_Save]: async (request) => workspace.saveSkill(request),
    [IpcChannel.Skills_Delete]: async (request) => {
      await workspace.deleteSkill(request)
    },
    [IpcChannel.Skills_OpenFolder]: async (request) => {
      const target = await workspace.resolveSkillOpenPath(request)
      if (target.isFile) {
        dependencies.showItemInFolder(target.path)
        return
      }
      const openError = await dependencies.openPath(target.path)
      if (openError) throw new Error(openError)
    },
    [IpcChannel.Skills_ImportFromDialog]: async ({ projectId, kind }, { window }) => {
      const selectedPath = await dependencies.pickSkillImportSource(window, kind)
      if (!selectedPath) return null
      return workspace.previewSkillImport(projectId, selectedPath)
    }
  }
}

export { createSkillHandlers }
