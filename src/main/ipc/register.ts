import { open, stat as statFile } from 'node:fs/promises'
import { detectExternalApps, openInExternalApp } from '@main/desktop/external-apps'
import { IpcError, type ThinkingSelection } from '@mico/protocol'
import { BrowserWindow, dialog, type IpcMainInvokeEvent, ipcMain, shell } from 'electron'

import { createAgentHandlers, createSubagentEventAttacher } from './handlers/agents'
import { createApprovalHandlers } from './handlers/approvals'
import { createChatHandlers } from './handlers/chat'
import { createDesktopHandlers } from './handlers/desktop'
import { createMcpHandlers } from './handlers/mcp'
import { createMemoryHandlers } from './handlers/memory'
import { createProviderHandlers } from './handlers/providers'
import { createSessionHandlers } from './handlers/sessions'
import { createSkillHandlers } from './handlers/skills'
import { createTaskHandlers } from './handlers/tasks'
import { createTerminalHandlers } from './handlers/terminal'
import type { IpcDependencies, IpcServices } from './handlers/types'
import { createWorkspaceHandlers } from './handlers/workspaces'
import { registerInvokeChannels } from './transport/define-channel'
import { RendererSenderGate } from './transport/renderer-sender-gate'

function createDefaultDependencies(): IpcDependencies {
  return {
    getWindow: (webContents) => BrowserWindow.fromWebContents(webContents),
    ipcMain,
    confirmMcpProgram: async (window, command, args) => {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        buttons: ['Cancel', 'Run program'],
        defaultId: 0,
        cancelId: 0,
        message: 'Run this local MCP server to discover its tools?',
        detail: `This program runs outside a sandbox with your account's permissions. Only continue if you trust it.\n\nExecutable: ${command}\nArguments: ${JSON.stringify(args)}`
      })
      return response === 1
    },
    openPath: (fullPath) => shell.openPath(fullPath),
    showItemInFolder: (fullPath) => shell.showItemInFolder(fullPath),
    externalApps: {
      list: () => detectExternalApps(),
      open: (input) =>
        openInExternalApp(input, {
          openPath: (fullPath) => shell.openPath(fullPath),
          showItemInFolder: (fullPath) => shell.showItemInFolder(fullPath)
        })
    },
    pickDirectory: async (window) => {
      const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] })
      return result.canceled ? undefined : result.filePaths[0]
    },
    pickSkillImportSource: async (window, kind) => {
      const properties: Array<'openFile' | 'openDirectory'> =
        kind === 'file'
          ? ['openFile']
          : kind === 'folder'
            ? ['openDirectory']
            : ['openFile', 'openDirectory']
      const result = await dialog.showOpenDialog(window, {
        title: 'Import skill folder or SKILL.md',
        properties,
        filters: [{ name: 'Skill Markdown', extensions: ['md'] }]
      })
      return result.canceled ? undefined : result.filePaths[0]
    },
    pickCodeDocuments: (window) =>
      dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections'] }),
    openFile: (filePath) => open(filePath, 'r'),
    stat: statFile
  }
}

function registerIpc(
  services: IpcServices,
  dependencies: IpcDependencies = createDefaultDependencies()
): void {
  const getCallingWindow = (event: IpcMainInvokeEvent): BrowserWindow => {
    if (
      event.senderFrame !== event.sender.mainFrame ||
      !services.mainWindow.isTrustedRendererUrl(event.senderFrame.url)
    ) {
      throw new IpcError('UNTRUSTED_SENDER', 'Untrusted IPC sender')
    }

    const window = dependencies.getWindow(event.sender)
    if (!window) {
      throw new IpcError('UNTRUSTED_SENDER', 'Window not found')
    }

    return window
  }

  const senderGate = new RendererSenderGate({
    abortAllTurns: (ownerId) => {
      services.activity.end(Number(ownerId))
      services.sessionHost.agent.abortAllTurns(ownerId)
    },
    cancelCompaction: (sessionId) => services.sessionHost.agent.cancelCompaction(sessionId)
  })

  const attachSubagentEvents = createSubagentEventAttacher({
    senderGate,
    sessionHost: services.sessionHost
  })

  const rememberThinkingEffort = (thinkingEffort: ThinkingSelection): void => {
    void services.preferences
      .patchDesktop((current) =>
        current.lastThinkingEffort === thinkingEffort
          ? current
          : { ...current, lastThinkingEffort: thinkingEffort }
      )
      .catch(() => undefined)
  }

  const handlerServices = {
    ...services,
    senderGate,
    attachSubagentEvents,
    rememberThinkingEffort
  }

  registerInvokeChannels(dependencies.ipcMain, getCallingWindow, {
    ...createDesktopHandlers(handlerServices, dependencies),
    ...createAgentHandlers(handlerServices),
    ...createApprovalHandlers(handlerServices),
    ...createTaskHandlers(handlerServices),
    ...createMemoryHandlers(handlerServices),
    ...createMcpHandlers(handlerServices, dependencies),
    ...createSkillHandlers(handlerServices, dependencies),
    ...createChatHandlers(handlerServices),
    ...createSessionHandlers(handlerServices),
    ...createWorkspaceHandlers(handlerServices, dependencies),
    ...createTerminalHandlers(handlerServices),
    ...createProviderHandlers(handlerServices)
  })
}

export { registerIpc }
