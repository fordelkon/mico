import { open, stat as statFile } from 'node:fs/promises'
import { detectExternalApps, openInExternalApp } from '@main/desktop/external-apps'
import { IpcError } from '@mico/protocol'
import { BrowserWindow, dialog, type IpcMainInvokeEvent, ipcMain, shell } from 'electron'

import { registerInvokeChannels } from './define-channel'
import { createAgentHandlers } from './handlers/agents'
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
import { RendererSenderGate } from './renderer-sender-gate'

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
    pickSkillImportSource: async (window) => {
      const result = await dialog.showOpenDialog(window, {
        title: 'Import skill folder or SKILL.md',
        properties: ['openFile', 'openDirectory'],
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

  registerInvokeChannels(dependencies.ipcMain, getCallingWindow, {
    ...createDesktopHandlers(services, dependencies),
    ...createAgentHandlers({ ...services, senderGate }),
    ...createApprovalHandlers({ ...services, senderGate }),
    ...createTaskHandlers(services),
    ...createMemoryHandlers(services),
    ...createMcpHandlers({ ...services, senderGate }, dependencies),
    ...createSkillHandlers(services, dependencies),
    ...createChatHandlers({ ...services, senderGate }),
    ...createSessionHandlers({ ...services, senderGate }),
    ...createWorkspaceHandlers(services, dependencies),
    ...createTerminalHandlers({ ...services, senderGate }),
    ...createProviderHandlers(services)
  })
}

export { registerIpc, type IpcDependencies, type IpcServices }
