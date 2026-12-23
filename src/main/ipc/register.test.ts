import type { ReadOptions } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelReasoningCapabilities, TurnStreamEvent } from '@mico/coding-agent/contracts'
import { IpcChannel } from '@shared/IpcChannel'
import Database from 'better-sqlite3'
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import type { McpServers } from '@main/ai/mcp'
import { Models } from '@main/ai/models'
import type { SessionHost } from '@main/ai/session'
import { Workspaces } from '@main/ai/workspace'
import { ProviderDatabase } from '@main/data/providers/database'
import type { AppearancePreferences } from '@main/desktop/appearance-preferences'
import type { MainWindow } from '@main/desktop/main-window'
import { registerIpc } from './register'

import type { Memories } from '@main/ai/memory'
import type { PreferencesStore } from '@main/desktop/preferences'
import type { SystemSettings } from './system-settings'
import type { DesktopActivity } from '@main/desktop/activity'
type Handler = Parameters<IpcMain['handle']>[1]
// SAFETY: structural subset of the fs FileHandle that the IPC attachment handlers consume;
// the offset union mirrors both fs read overloads so the double stays assignable to the real handle.
type IpcFileHandle = {
  close: () => Promise<void>
  read: (
    buffer: Uint8Array,
    offset?: number | ReadOptions | null,
    length?: number,
    position?: number
  ) => Promise<{ bytesRead: number; buffer: Uint8Array }>
}

function createFileHandle(bytes: Uint8Array, maxChunkSize = bytes.byteLength) {
  return {
    close: vi.fn<IpcFileHandle['close']>().mockResolvedValue(undefined),
    read: vi.fn<IpcFileHandle['read']>(async (buffer, offset, length, position) => {
      const from = position ?? 0
      const chunk = bytes.subarray(from, from + Math.min(length ?? bytes.byteLength, maxChunkSize))
      buffer.set(chunk, Number(offset ?? 0))
      return { buffer, bytesRead: chunk.byteLength }
    })
  }
}

function createHarness(options: { hasWindow?: boolean } = {}) {
  const handlers = new Map<string, Handler>()
  // SAFETY: structural subset of BrowserWindow with only the state accessors
  // the window-control handlers call directly; the full window is never used.
  const window = Object.assign(Object.create(null) as BrowserWindow, {
    close: vi.fn<BrowserWindow['close']>(),
    isFocused: vi.fn<BrowserWindow['isFocused']>(() => true),
    isFullScreen: vi.fn<BrowserWindow['isFullScreen']>(() => false),
    isMaximized: vi.fn<BrowserWindow['isMaximized']>(() => false),
    maximize: vi.fn<BrowserWindow['maximize']>(),
    minimize: vi.fn<BrowserWindow['minimize']>(),
    setFullScreen: vi.fn<BrowserWindow['setFullScreen']>(),
    unmaximize: vi.fn<BrowserWindow['unmaximize']>()
  })
  const turnExecutor = {
    respondToPermission: vi.fn<SessionHost['respondToPermission']>(),
    abortTurn: vi.fn<SessionHost['agent']['abortTurn']>(),
    steerTurn: vi.fn<SessionHost['agent']['steerTurn']>(),
    listSteering: vi.fn<SessionHost['sessions']['listSteering']>(),
    abortAllTurns: vi.fn<SessionHost['agent']['abortAllTurns']>(),
    startTurn: vi.fn<SessionHost['agent']['startTurn']>()
  }
  const modelProfile = {
    getCapabilities: vi.fn<SessionHost['agent']['getCapabilities']>(),
    updateSessionModelEntry: vi.fn<SessionHost['agent']['setSessionModelEntry']>(),
    updateSessionThinkingEffort: vi.fn<SessionHost['agent']['setSessionThinkingEffort']>()
  }
  const mainWindow = {
    isTrustedRendererUrl: vi.fn<MainWindow['isTrustedRendererUrl']>(() => true)
  }
  const appearancePreferences = {
    getThemeState: vi.fn<AppearancePreferences['getThemeState']>(),
    setAppearancePreference: vi.fn<AppearancePreferences['setAppearancePreference']>(),
    setThemePreferences: vi.fn<AppearancePreferences['setThemePreferences']>()
  }
  const provider = {
    addModel: vi.fn<Models['addModel']>(),
    discoverModels: vi.fn<Models['discoverModels']>(),
    getLibrary: vi.fn<Models['getLibrary']>(),
    saveLibrary: vi.fn<Models['saveLibrary']>(),
    syncModels: vi.fn<Models['syncModels']>(),
    testModel: vi.fn<Models['testModel']>()
  }
  const session = {
    createSession: vi.fn<SessionHost['sessions']['createSession']>(),
    deleteSession: vi.fn<SessionHost['sessions']['deleteSession']>(),
    listSessions: vi.fn<SessionHost['sessions']['listSessions']>(),
    loadSession: vi.fn<SessionHost['sessions']['loadSession']>(),
    getSessionDiagnostics: vi.fn<SessionHost['sessions']['getSessionDiagnostics']>(),
    updateFollowUps: vi.fn<SessionHost['sessions']['updateFollowUps']>(),
    renameSession: vi.fn<SessionHost['sessions']['renameSession']>()
  }
  const sessionCompactor = {
    compact: vi.fn<SessionHost['agent']['compact']>(),
    cancel: vi.fn<SessionHost['agent']['cancelCompaction']>().mockResolvedValue(undefined)
  }
  const workspace = Object.assign(new Workspaces(), {
    addProject: vi.fn<Workspaces['addProject']>(),
    archiveProject: vi.fn<Workspaces['archiveProject']>(),
    getActiveProjectContext: vi.fn<Workspaces['getActiveProjectContext']>(),
    getDefaultWorkspaceContext: vi.fn<Workspaces['getDefaultWorkspaceContext']>(() => ({
      kind: 'project' as const,
      projectId: 'default',
      rootPath: '/workspaces/default'
    })),
    getProjectContext: vi.fn<Workspaces['getProjectContext']>(),
    listProjects: vi.fn<Workspaces['listProjects']>(),
    renameProject: vi.fn<Workspaces['renameProject']>(),
    setDefaultProject: vi.fn<Workspaces['setDefaultProject']>()
  })
  const openPath = vi.fn<(fullPath: string) => Promise<string>>().mockResolvedValue('')
  const pickCodeDocuments =
    vi.fn<(window: BrowserWindow) => Promise<{ canceled: boolean; filePaths: string[] }>>()
  pickCodeDocuments.mockResolvedValue({ canceled: true, filePaths: [] })
  const openFile = vi.fn<(filePath: string) => Promise<IpcFileHandle>>()
  const stat = vi.fn<(filePath: string) => Promise<{ size: number }>>()

  const activity = {
    begin: vi.fn<DesktopActivity['begin']>(),
    end: vi.fn<DesktopActivity['end']>(),
    observe: vi.fn<DesktopActivity['observe']>(),
    sync: vi.fn<DesktopActivity['sync']>()
  }
  const confirmMcpProgram = vi
    .fn<(owner: BrowserWindow, command: string, args: string[]) => Promise<boolean>>()
    .mockResolvedValue(false)
  const discover = vi.fn<McpServers['discover']>()
  registerIpc(
    {
      activity,
      memories: { manage: vi.fn<Memories['manage']>() },
      systemSettings: { manage: vi.fn<SystemSettings['manage']>() },
      preferences: {
        get: vi.fn<PreferencesStore['get']>(),
        update: vi.fn<PreferencesStore['update']>()
      },
      mcp: {
        list: vi.fn<McpServers['list']>(),
        discover,
        save: vi.fn<McpServers['save']>(),
        remove: vi.fn<McpServers['remove']>()
      },
      mainWindow,
      appearancePreferences,
      models: provider,
      sessionHost: {
        agent: {
          abortAllTurns: turnExecutor.abortAllTurns,
          abortTurn: turnExecutor.abortTurn,
          startTurn: turnExecutor.startTurn,
          steerTurn: turnExecutor.steerTurn,
          getCapabilities: modelProfile.getCapabilities,
          setSessionModelEntry: modelProfile.updateSessionModelEntry,
          setSessionThinkingEffort: modelProfile.updateSessionThinkingEffort,
          compact: sessionCompactor.compact,
          cancelCompaction: sessionCompactor.cancel
        },
        sessions: {
          ...session,
          listSteering: turnExecutor.listSteering
        },
        respondToPermission: turnExecutor.respondToPermission
      },
      workspace
    },
    {
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      confirmMcpProgram,
      // SAFETY: The chat handlers only use this value to establish a trusted calling window.
      getWindow: () => (options.hasWindow === false ? null : window),
      openPath,
      pickDirectory: async () => undefined,
      pickCodeDocuments,
      openFile,
      stat
    }
  )

  return {
    activity,
    confirmMcpProgram,
    discover,
    turnExecutor,
    modelProfile,
    handlers,
    mainWindow,
    appearancePreferences,
    provider,
    session,
    sessionCompactor,
    openPath,
    pickCodeDocuments,
    openFile,
    stat,
    window,
    workspace,
    event: createEvent({ id: 42 }).event
  }
}

async function createAttachmentHarness({
  filePaths = [],
  file,
  chunkSize,
  size
}: {
  filePaths?: string[]
  file?: Uint8Array
  chunkSize?: number
  size?: number
} = {}) {
  const harness = createHarness()
  harness.pickCodeDocuments.mockResolvedValue({ canceled: false, filePaths })
  if (size !== undefined) harness.stat.mockResolvedValue({ size })
  if (file) harness.openFile.mockResolvedValue(createFileHandle(file, chunkSize))
  return harness
}

function createEvent({
  id,
  frameDestroyed = false,
  isMainFrame = true,
  trusted = true
}: {
  id: number
  frameDestroyed?: boolean
  isMainFrame?: boolean
  trusted?: boolean
}) {
  const destroyedListeners: Array<() => void> = []
  const senderFrame = { isDestroyed: vi.fn<() => boolean>(() => frameDestroyed) }
  const sender = {
    id,
    mainFrame: senderFrame,
    isDestroyed: vi.fn<() => boolean>(() => false),
    once: vi.fn<(event: string, listener: () => void) => void>((event, listener) => {
      if (event === 'destroyed') destroyedListeners.push(listener)
    }),
    on: vi.fn<
      (
        event: string,
        listener: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void
      ) => void
    >(),
    send: vi.fn<(channel: string, ...args: unknown[]) => void>()
  }
  const invokingFrame = isMainFrame ? sender.mainFrame : {}

  // SAFETY: The handlers exercise only sender identity, sender frame identity, and fake event methods.
  const event = Object.assign(Object.create(null) as IpcMainInvokeEvent, {
    sender,
    senderFrame: invokingFrame
  })

  return { destroyedListeners, event, sender, trusted }
}

const startTurnRequest = {
  sessionId: 'session-1',
  requestId: 'request-1',
  userMessage: { role: 'user', parts: [{ type: 'text', text: 'Hello' }] }
}

describe('MCP discovery', () => {
  it('user cancels when asked to run an MCP program, then discovery never starts', async () => {
    const { handlers, event, confirmMcpProgram, discover } = createHarness()
    const request = {
      id: crypto.randomUUID(),
      name: 'Local',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      allowedTools: [],
      enabled: false
    }
    await expect(handlers.get(IpcChannel.Mcp_Discover)?.(event, request)).resolves.toBeNull()
    expect(confirmMcpProgram).toHaveBeenCalledWith(expect.anything(), 'node', ['server.js'])
    expect(discover).not.toHaveBeenCalled()
  })
})

describe('registerIpc provider library', () => {
  const emptyLibrary = {
    configurations: [],
    customProviders: [],
    enabledProviderIds: [],
    models: [],
    selectedModelId: null,
    selectedProviderId: null
  }

  it.each([
    ['model selection', { selectedModelId: '' }],
    ['provider URL', { configurations: [{ provider: 'ollama', baseUrl: 'ftp://example.com' }] }]
  ])('user saves an invalid %s when committing a draft, then it is rejected', (_field, invalid) => {
    const harness = createHarness()
    const save = harness.handlers.get(IpcChannel.Providers_SaveLibrary)!

    expect(() => save(harness.event, { ...emptyLibrary, ...invalid })).toThrow(
      'Invalid provider library'
    )
    expect(harness.provider.saveLibrary).not.toHaveBeenCalled()
  })

  it('user saves a draft when the result has a missing selected model, then it is rejected', async () => {
    const harness = createHarness()
    harness.provider.saveLibrary.mockResolvedValue({
      ...emptyLibrary,
      selectedModelId: 'missing-model'
    })
    const save = harness.handlers.get(IpcChannel.Providers_SaveLibrary)!

    await expect(save(harness.event, emptyLibrary)).rejects.toThrow(
      'Invalid response for providers:save-library'
    )
  })

  it('user deletes providers in sequence when the second owns the selected model, then both removals persist', async () => {
    const userDataPath = await mkdtemp(join(tmpdir(), 'mico-provider-removal-'))
    const database = new ProviderDatabase({
      getUserDataPath: () => userDataPath,
      openDatabase: () => new Database(':memory:')
    })
    try {
      const models = new Models({ database })
      await models.initialize()
      const harness = createHarness()
      harness.provider.saveLibrary.mockImplementation((library) => models.saveLibrary(library))
      const save = harness.handlers.get(IpcChannel.Providers_SaveLibrary)!
      const initial = await save(harness.event, {
        ...models.getLibrary(),
        customProviders: ['first', 'second'].map((id) => ({
          id,
          name: id,
          apiFormat: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          enabled: true,
          headers: {},
          icon: 'cloud'
        })),
        enabledProviderIds: ['first', 'second'],
        models: ['first', 'second'].map((provider) => ({
          id: `${provider}-model`,
          provider,
          modelId: 'example-model',
          displayName: 'Example model',
          enabled: true
        })),
        selectedModelId: 'second-model',
        selectedProviderId: 'second'
      })
      const afterFirst = await save(harness.event, {
        ...initial,
        customProviders: initial.customProviders.filter(({ id }) => id !== 'first'),
        models: initial.models.filter(({ provider }) => provider !== 'first')
      })
      expect(afterFirst.selectedModelId).toBe('second-model')

      const afterSecond = await save(harness.event, {
        ...afterFirst,
        customProviders: [],
        models: []
      })

      expect(afterSecond).toMatchObject({
        customProviders: [],
        enabledProviderIds: [],
        models: [],
        selectedModelId: null,
        selectedProviderId: null
      })
      expect(models.getLibrary()).toEqual(afterSecond)
    } finally {
      database.connection.close()
      await rm(userDataPath, { force: true, recursive: true })
    }
  })
})

describe('registerIpc skill catalog', () => {
  it('user browses a model-only skill when opening settings, then its source document is readable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-settings-skill-'))
    try {
      const base = join(root, '.agents/skills/mico-settings-hidden')
      const content =
        '---\nname: mico-settings-hidden\ndescription: Model guidance\nuser-invocable: false\n---\n# Private guidance\nRead carefully.'
      await mkdir(base, { recursive: true })
      await writeFile(join(base, 'SKILL.md'), content)
      const { handlers, event, workspace } = createHarness()
      workspace.getProjectContext.mockReturnValue({
        kind: 'project',
        projectId: 'registered',
        rootPath: root
      })
      const catalog: unknown = await handlers.get('skills:list')?.(event, {
        projectId: 'registered'
      })
      expect(catalog).toMatchObject({
        skills: expect.arrayContaining([
          expect.objectContaining({
            id: 'project-agents:mico-settings-hidden',
            userInvocable: false
          })
        ])
      })
      const document: unknown = await handlers.get('skills:read-document')?.(event, {
        projectId: 'registered',
        skillId: 'project-agents:mico-settings-hidden'
      })
      expect(document).toEqual({ content, body: '# Private guidance\nRead carefully.' })
      await expect(
        handlers.get('skills:read-document')?.(event, {
          projectId: 'registered',
          skillId: 'mico-settings-hidden'
        })
      ).rejects.toThrow('Unknown skill')
      await expect(
        handlers.get('skills:read-document')?.(event, {
          projectId: 'registered',
          skillId: '../../private'
        })
      ).rejects.toThrow('Unknown skill')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    IpcChannel.Skills_List,
    IpcChannel.Skills_ReadDocument,
    IpcChannel.Chat_GetSkillCatalog
  ])('user supplies a filesystem root when calling %s, then IPC rejects it', (channel) => {
    const { handlers, event, workspace } = createHarness()
    expect(() =>
      handlers.get(channel)?.(event, {
        projectId: 'registered',
        skillId: 'project-agents:review',
        cwd: '/private'
      })
    ).toThrow(/Invalid skill/)
    expect(workspace.getProjectContext).not.toHaveBeenCalled()
  })

  it('user selects a project when requesting skills, then its registered directory supplies the catalog', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-ipc-skill-'))
    try {
      const base = join(root, '.agents/skills/mico-ipc-catalog')
      await mkdir(base, { recursive: true })
      await writeFile(
        join(base, 'SKILL.md'),
        '---\nname: mico-ipc-catalog\ndescription: Project catalog\ndisable-model-invocation: true\n---\nCatalog instructions'
      )
      const { handlers, event, workspace } = createHarness()
      workspace.getProjectContext.mockReturnValue({
        kind: 'project',
        projectId: 'registered',
        rootPath: root
      })
      const catalog: unknown = await handlers.get(IpcChannel.Chat_GetSkillCatalog)?.(event, {
        projectId: 'registered'
      })
      expect(catalog).toMatchObject({
        skills: expect.arrayContaining([
          expect.objectContaining({
            id: 'project-agents:mico-ipc-catalog',
            name: 'mico-ipc-catalog',
            description: 'Project catalog',
            source: 'project-agents',
            userInvocable: true,
            disableModelInvocation: true
          })
        ])
      })
      expect(workspace.getProjectContext).toHaveBeenCalledWith('registered')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('user has no project when opening the catalog, then no filesystem skills are exposed', async () => {
    const { handlers, event, workspace } = createHarness()
    await expect(handlers.get(IpcChannel.Chat_GetSkillCatalog)?.(event, {})).resolves.toEqual({
      skills: [],
      diagnostics: []
    })
    expect(workspace.getProjectContext).not.toHaveBeenCalled()
  })

  it('user selects an unknown project when requesting skills, then project ownership rejects it', async () => {
    const { handlers, event, workspace } = createHarness()
    workspace.getProjectContext.mockImplementation(() => {
      throw new Error('Project does not exist.')
    })
    await expect(
      handlers.get(IpcChannel.Chat_GetSkillCatalog)?.(event, { projectId: '/private' })
    ).rejects.toThrow('Project does not exist.')
    expect(workspace.getProjectContext).toHaveBeenCalledWith('/private')
  })
})

describe('registerIpc window control handlers', () => {
  it('user gets the focus state when the renderer asks, then it reflects that window', () => {
    const { handlers, window, event } = createHarness()

    expect(handlers.get(IpcChannel.WindowControls_IsFocused)?.(event)).toBe(true)
    expect(window.isFocused).toHaveBeenCalled()
  })
})

describe('registerIpc attachment handlers', () => {
  it('user gets document text when picking files, then only name and content come back', async () => {
    const { handlers, openFile, event } = await createAttachmentHarness({
      filePaths: ['/tmp/a.ts'],
      size: 22,
      file: new TextEncoder().encode('export const value = 1')
    })

    await expect(handlers.get(IpcChannel.Attachments_PickCodeDocuments)?.(event)).resolves.toEqual([
      { type: 'document', name: 'a.ts', text: 'export const value = 1' }
    ])
    expect(openFile).toHaveBeenCalledWith('/tmp/a.ts')
  })

  it('user cannot attach an unsupported file type when picked, then no file is read', async () => {
    const { handlers, openFile, stat, event } = await createAttachmentHarness({
      filePaths: ['/tmp/archive.zip']
    })

    await expect(handlers.get(IpcChannel.Attachments_PickCodeDocuments)?.(event)).rejects.toThrow(
      'Only code and text documents can be attached.'
    )
    expect(stat).not.toHaveBeenCalled()
    expect(openFile).not.toHaveBeenCalled()
  })

  it('user learns a file is too large when it exceeds 256 KiB, then it is never read', async () => {
    const { handlers, openFile, event } = await createAttachmentHarness({
      filePaths: ['/tmp/large.ts'],
      size: 256 * 1024 + 1
    })

    await expect(handlers.get(IpcChannel.Attachments_PickCodeDocuments)?.(event)).rejects.toThrow(
      'larger than 256 KiB'
    )
    expect(openFile).not.toHaveBeenCalled()
  })

  it('user cannot attach binary data when a file is not UTF-8, then it is rejected', async () => {
    const { handlers, event } = await createAttachmentHarness({
      filePaths: ['/tmp/binary.ts'],
      size: 2,
      file: Uint8Array.from([0xc3, 0x28])
    })

    await expect(handlers.get(IpcChannel.Attachments_PickCodeDocuments)?.(event)).rejects.toThrow(
      'not valid UTF-8'
    )
  })

  it('user is stopped when the batch exceeds 1 MiB, then it is rejected', async () => {
    const { handlers, openFile, event } = await createAttachmentHarness({
      filePaths: Array.from({ length: 5 }, (_, index) => `/tmp/${index}.ts`),
      size: 256 * 1024,
      file: new Uint8Array(256 * 1024)
    })

    await expect(handlers.get(IpcChannel.Attachments_PickCodeDocuments)?.(event)).rejects.toThrow(
      'exceed the 1 MiB total limit'
    )
    expect(openFile).toHaveBeenCalledTimes(4)
  })

  it('user gets no documents when the picker is cancelled, then an empty list resolves', async () => {
    const { handlers, event } = createHarness()

    await expect(handlers.get(IpcChannel.Attachments_PickCodeDocuments)?.(event)).resolves.toEqual(
      []
    )
  })

  it('user still gets full text when the filesystem reads short, then it is complete', async () => {
    const source = new TextEncoder().encode('export {}')
    const { handlers, event } = await createAttachmentHarness({
      filePaths: ['/tmp/short.ts'],
      size: source.byteLength,
      file: source,
      chunkSize: 2
    })

    await expect(handlers.get(IpcChannel.Attachments_PickCodeDocuments)?.(event)).resolves.toEqual([
      { type: 'document', name: 'short.ts', text: 'export {}' }
    ])
  })

  it('user is asked to shorten the name when it is too long, then no file is read', async () => {
    const name = `${'a'.repeat(198)}.ts`
    const { handlers, openFile, stat, event } = await createAttachmentHarness({
      filePaths: [`/tmp/${name}`]
    })

    await expect(handlers.get(IpcChannel.Attachments_PickCodeDocuments)?.(event)).rejects.toThrow(
      'Shorten or rename'
    )
    expect(stat).not.toHaveBeenCalled()
    expect(openFile).not.toHaveBeenCalled()
  })
})

describe('registerIpc chat handlers', () => {
  it('user answers an approval when invoking IPC, then the trusted sender owns the decision', () => {
    const { turnExecutor, handlers, event } = createHarness()
    const response = { approvalId: '00000000-0000-4000-8000-000000000001', decision: 'allow' }
    handlers.get(IpcChannel.Chat_RespondToPermission)?.(event, response)
    expect(turnExecutor.respondToPermission).toHaveBeenCalledWith('42', response)
  })

  it('user sends arbitrary approval input when invoking IPC, then malformed decisions are rejected', () => {
    const { turnExecutor, handlers, event } = createHarness()
    expect(() =>
      handlers.get(IpcChannel.Chat_RespondToPermission)?.(event, {
        approvalId: 'invalid',
        decision: 'allow',
        input: { command: 'changed' }
      })
    ).toThrow('Invalid tool approval response')
    expect(turnExecutor.respondToPermission).not.toHaveBeenCalled()
  })
  it('user gets model capabilities when the renderer asks, then they are returned', async () => {
    const { modelProfile, handlers, mainWindow, event } = createHarness()
    const capabilities: ModelReasoningCapabilities = {
      selectableEfforts: ['medium', 'high'],
      defaultEffort: 'medium'
    }
    modelProfile.getCapabilities.mockResolvedValue(capabilities)
    mainWindow.isTrustedRendererUrl.mockReturnValue(true)

    await expect(handlers.get(IpcChannel.Chat_GetCapabilities)?.(event)).resolves.toEqual(
      capabilities
    )
    expect(modelProfile.getCapabilities).toHaveBeenCalledOnce()
  })

  it('user requests capabilities when a handler returns no result, then IPC rejects the response', async () => {
    const { handlers, event } = createHarness()
    await expect(async () =>
      handlers.get(IpcChannel.Chat_GetCapabilities)?.(event)
    ).rejects.toThrow(
      'Invalid response for chat:get-capabilities. Restart the application and try again.'
    )
  })

  it('user sees turn events when a turn runs, then they go only to the starting sender', () => {
    const { turnExecutor, handlers } = createHarness()
    const { event, sender } = createEvent({ id: 42 })
    let emit: ((event: TurnStreamEvent) => void) | undefined
    let emitTitleUpdated: ((update: { sessionId: string; title: string }) => void) | undefined
    turnExecutor.startTurn.mockImplementation((_input, sink, titleSink) => {
      emit = sink
      emitTitleUpdated = titleSink
    })

    handlers.get(IpcChannel.Chat_StartTurn)?.(event, startTurnRequest)
    emit?.({ type: 'finish', requestId: 'request-1' })
    emitTitleUpdated?.({ sessionId: 'session-1', title: 'Greet the user' })

    expect(turnExecutor.startTurn).toHaveBeenCalledWith(
      { ownerId: '42', request: startTurnRequest },
      expect.any(Function),
      expect.any(Function)
    )
    expect(sender.send).toHaveBeenCalledWith(IpcChannel.Chat_TurnEvent, {
      type: 'finish',
      requestId: 'request-1'
    })
    expect(sender.send).toHaveBeenCalledWith(IpcChannel.Sessions_TitleUpdated, {
      sessionId: 'session-1',
      title: 'Greet the user'
    })
  })

  it('user cannot start a turn when the user message is missing, then it is rejected', () => {
    const { turnExecutor, handlers, event } = createHarness()

    expect(() =>
      handlers.get(IpcChannel.Chat_StartTurn)?.(event, {
        sessionId: 'session-1',
        requestId: 'request-1',
        userMessage: { role: 'assistant', parts: [{ type: 'text', text: 'Not a prompt' }] }
      })
    ).toThrow('Invalid turn request')
    expect(turnExecutor.startTurn).not.toHaveBeenCalled()
  })

  it('user cannot start a turn when the conversation ID is legacy, then it is rejected', () => {
    const { turnExecutor, handlers, event } = createHarness()

    expect(() =>
      handlers.get(IpcChannel.Chat_StartTurn)?.(event, {
        conversationId: 'conversation-1',
        requestId: 'request-1',
        userMessage: { role: 'user', parts: [{ type: 'text', text: 'Hello' }] }
      })
    ).toThrow('Invalid turn request')
    expect(turnExecutor.startTurn).not.toHaveBeenCalled()
  })

  it('user sends a correction when a reply is active, then only valid input reaches its owner', () => {
    const { turnExecutor, handlers, event } = createHarness()
    const steer = handlers.get(IpcChannel.Chat_SteerTurn)
    const request = {
      sessionId: 'session-1',
      requestId: 'request-1',
      id: 'correction-1',
      text: 'Read only.'
    }
    expect(() => steer?.(event, { ...request, text: '   ' })).toThrow('Invalid steering request')
    expect(turnExecutor.steerTurn).not.toHaveBeenCalled()
    const receipt = { ...request, turnId: 'turn-1', turnOrdinal: 1, status: 'pending' as const }
    turnExecutor.steerTurn.mockReturnValue(receipt)
    expect(steer?.(event, request)).toEqual(receipt)
    expect(turnExecutor.steerTurn).toHaveBeenCalledWith({ ownerId: '42', request })
  })

  it('user aborts a turn when requested, then the abort is scoped to that sender', () => {
    const { turnExecutor, handlers, event } = createHarness()

    handlers.get(IpcChannel.Chat_AbortTurn)?.(event, 'request-1')

    expect(turnExecutor.abortTurn).toHaveBeenCalledWith({
      ownerId: '42',
      requestId: 'request-1'
    })
  })

  it.each([undefined, '', { requestId: 'request-1' }])(
    'user cannot abort a turn when the request is invalid, then nothing is delegated',
    (input) => {
      const { turnExecutor, handlers, event } = createHarness()

      expect(() => handlers.get(IpcChannel.Chat_AbortTurn)?.(event, input)).toThrow(
        'Invalid turn request'
      )
      expect(turnExecutor.abortTurn).not.toHaveBeenCalled()
    }
  )

  it.each([
    {
      label: 'subframe sender',
      isMainFrame: false,
      trusted: true,
      hasWindow: true,
      expectedError: 'Untrusted IPC sender'
    },
    {
      label: 'untrusted URL',
      isMainFrame: true,
      trusted: false,
      hasWindow: true,
      expectedError: 'Untrusted IPC sender'
    },
    {
      label: 'missing window',
      isMainFrame: true,
      trusted: true,
      hasWindow: false,
      expectedError: 'Window not found'
    }
  ])(
    'user invokes IPC when $label fails authorization, then it rejects without delegating',
    ({ isMainFrame, trusted, hasWindow, expectedError }) => {
      const { turnExecutor, handlers, mainWindow } = createHarness({ hasWindow })
      mainWindow.isTrustedRendererUrl.mockReturnValue(trusted)
      const { event } = createEvent({ id: 42, isMainFrame, trusted })

      expect(() => handlers.get(IpcChannel.Chat_StartTurn)?.(event, startTurnRequest)).toThrow(
        expectedError
      )
      expect(turnExecutor.startTurn).not.toHaveBeenCalled()
    }
  )

  it('user loses a window when turns and compactions run, then IPC wires sender teardown to activity and agent cleanup', async () => {
    const { activity, turnExecutor, sessionCompactor, handlers } = createHarness()
    const { event, destroyedListeners } = createEvent({ id: 42 })
    const pending = Promise.withResolvers<Awaited<ReturnType<SessionHost['agent']['compact']>>>()
    sessionCompactor.compact.mockReturnValue(pending.promise)
    const compactionRequest = { sessionId: 'session-1', requestId: 'summary-1' }

    handlers.get(IpcChannel.Chat_StartTurn)?.(event, startTurnRequest)
    const compacting = handlers.get(IpcChannel.Sessions_Compact)?.(event, compactionRequest)
    await handlers.get(IpcChannel.Sessions_CancelCompact)?.(event, compactionRequest)
    expect(sessionCompactor.cancel).toHaveBeenCalledTimes(1)
    expect(sessionCompactor.cancel).toHaveBeenCalledWith('session-1')

    for (const listener of destroyedListeners) listener()
    expect(activity.end).toHaveBeenCalledWith(42)
    expect(turnExecutor.abortAllTurns).toHaveBeenCalledWith('42')
    expect(sessionCompactor.cancel).toHaveBeenCalledTimes(2)
    expect(sessionCompactor.cancel).toHaveBeenLastCalledWith('session-1')

    pending.resolve({ status: 'cancelled' })
    await compacting
  })
})

describe('registerIpc session profile handlers', () => {
  it('user sets model and thinking effort when the input is valid, then both apply', () => {
    const { modelProfile, handlers, event } = createHarness()

    handlers.get(IpcChannel.Sessions_SetModelEntry)?.(event, {
      sessionId: 'session-1',
      modelEntryId: 'ollama:qwen3'
    })
    handlers.get(IpcChannel.Sessions_SetThinkingEffort)?.(event, {
      sessionId: 'session-1',
      thinkingEffort: 'high'
    })

    expect(modelProfile.updateSessionModelEntry).toHaveBeenCalledWith('session-1', 'ollama:qwen3')
    expect(modelProfile.updateSessionThinkingEffort).toHaveBeenCalledWith('session-1', 'high')
  })

  it.each([
    [IpcChannel.Sessions_SetModelEntry, { sessionId: 'session-1', modelEntryId: '' }],
    [IpcChannel.Sessions_SetThinkingEffort, { sessionId: '', thinkingEffort: 'high' }],
    [IpcChannel.Sessions_SetThinkingEffort, { sessionId: 'session-1', thinkingEffort: 'invalid' }]
  ])(
    'user cannot update the profile when the input is invalid, then nothing applies',
    (channel, input) => {
      const { modelProfile, handlers, event } = createHarness()

      expect(() => handlers.get(channel)?.(event, input)).toThrow(
        /Invalid session (model|thinking effort)/
      )
      expect(modelProfile.updateSessionModelEntry).not.toHaveBeenCalled()
      expect(modelProfile.updateSessionThinkingEffort).not.toHaveBeenCalled()
    }
  )
})

describe('registerIpc session handlers', () => {
  it('user starts in the chosen project when creating a session, then it seeds the cwd', () => {
    const { handlers, session, workspace, event } = createHarness()
    session.createSession.mockReturnValue({
      id: 'session-1',
      title: 'Project chat',
      projectId: 'project-1',
      cwd: '/projects/one',
      defaultProfile: null,
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: 1
    })
    workspace.getActiveProjectContext.mockReturnValue({
      kind: 'project',
      projectId: 'project-1',
      rootPath: '/projects/one'
    })

    handlers.get(IpcChannel.Sessions_Create)?.(event, {
      title: 'Project chat',
      projectId: 'project-1'
    })

    expect(session.createSession).toHaveBeenCalledWith({
      title: 'Project chat',
      defaultProfile: null,
      projectId: 'project-1',
      cwd: '/projects/one'
    })
  })
  it('user gets an error when session input is invalid, then no mutation is delegated', () => {
    const { handlers, session, event } = createHarness()

    expect(() => handlers.get(IpcChannel.Sessions_Create)?.(event, { title: '' })).toThrow(
      'Invalid session request'
    )
    expect(() => handlers.get(IpcChannel.Sessions_Load)?.(event, '')).toThrow('Invalid session ID')
    expect(() => handlers.get(IpcChannel.Sessions_Delete)?.(event, '')).toThrow(
      'Invalid session ID'
    )
    expect(() =>
      handlers.get(IpcChannel.Sessions_Rename)?.(event, { sessionId: '', title: '' })
    ).toThrow('Invalid session rename')
    expect(session.createSession).not.toHaveBeenCalled()
    expect(session.loadSession).not.toHaveBeenCalled()
    expect(session.deleteSession).not.toHaveBeenCalled()
    expect(session.renameSession).not.toHaveBeenCalled()
  })
})

describe('registerIpc session compaction handlers', () => {
  const request = { sessionId: 'session-1', requestId: 'summary-1' }

  it('user starts a summary when trusted, then receives its durable outcome', async () => {
    const { handlers, sessionCompactor, event } = createHarness()
    const outcome = { status: 'accepted', checkpointEventId: 'checkpoint-1' } as const
    sessionCompactor.compact.mockResolvedValue(outcome)
    await expect(handlers.get(IpcChannel.Sessions_Compact)?.(event, request)).resolves.toEqual(
      outcome
    )
    expect(sessionCompactor.compact).toHaveBeenCalledWith('session-1')
  })

  it('user sends an invalid summary task when invoking, then nothing starts', () => {
    const { handlers, sessionCompactor, event } = createHarness()
    expect(() =>
      handlers.get(IpcChannel.Sessions_Compact)?.(event, { sessionId: 'session-1' })
    ).toThrow('Invalid summary request')
    expect(sessionCompactor.compact).not.toHaveBeenCalled()
  })
})

describe('registerIpc workspace handlers', () => {
  const project = {
    id: 'project-1',
    name: 'One',
    rootPath: '/projects/one',
    isDefault: false,
    available: true
  }

  it.each([
    {
      channel: IpcChannel.Workspaces_List,
      setup: (harness: ReturnType<typeof createHarness>) => {
        harness.workspace.listProjects.mockResolvedValue([project])
      },
      input: undefined,
      expected: [project],
      assert: (harness: ReturnType<typeof createHarness>) => {
        expect(harness.workspace.listProjects).toHaveBeenCalledOnce()
      }
    },
    {
      channel: IpcChannel.Workspaces_SetDefault,
      setup: (harness: ReturnType<typeof createHarness>) => {
        harness.workspace.setDefaultProject.mockResolvedValue({ ...project, isDefault: true })
      },
      input: 'project-1',
      expected: { ...project, isDefault: true },
      assert: (harness: ReturnType<typeof createHarness>) => {
        expect(harness.workspace.setDefaultProject).toHaveBeenCalledWith('project-1')
      }
    },
    {
      channel: IpcChannel.Workspaces_Rename,
      setup: (harness: ReturnType<typeof createHarness>) => {
        harness.workspace.renameProject.mockResolvedValue({ ...project, name: 'Renamed' })
      },
      input: { projectId: 'project-1', name: 'Renamed' },
      expected: { ...project, name: 'Renamed' },
      assert: (harness: ReturnType<typeof createHarness>) => {
        expect(harness.workspace.renameProject).toHaveBeenCalledWith('project-1', 'Renamed')
      }
    },
    {
      channel: IpcChannel.Workspaces_Reveal,
      setup: (harness: ReturnType<typeof createHarness>) => {
        harness.workspace.getActiveProjectContext.mockReturnValue({
          kind: 'project',
          projectId: 'project-1',
          rootPath: '/projects/one'
        })
      },
      input: 'project-1',
      expected: undefined,
      assert: (harness: ReturnType<typeof createHarness>) => {
        expect(harness.workspace.getActiveProjectContext).toHaveBeenCalledWith('project-1')
        expect(harness.openPath).toHaveBeenCalledWith('/projects/one')
      }
    }
  ])(
    'user invokes $channel when workspace input is valid, then IPC delegates to the workspace owner',
    async ({ channel, setup, input, expected, assert }) => {
      const harness = createHarness()
      setup(harness)

      await expect(
        Promise.resolve(harness.handlers.get(channel)?.(harness.event, input))
      ).resolves.toEqual(expected)
      assert(harness)
    }
  )

  it('user reveals a workspace when opening the folder fails, then IPC surfaces an open error', async () => {
    const { handlers, openPath, workspace, event } = createHarness()
    workspace.getActiveProjectContext.mockReturnValue({
      kind: 'project',
      projectId: 'project-1',
      rootPath: '/projects/one'
    })
    openPath.mockResolvedValue('Permission denied')

    await expect(handlers.get(IpcChannel.Workspaces_Reveal)?.(event, 'project-1')).rejects.toThrow(
      'Unable to open workspace folder'
    )
  })

  it('user cannot archive a project when the ID is invalid, then it is rejected', () => {
    const { handlers, event } = createHarness()

    expect(() => handlers.get(IpcChannel.Workspaces_Archive)?.(event, '')).toThrow(
      'Invalid workspace project ID'
    )
  })
})

describe('registerIpc theme handlers', () => {
  const themePreferences = {
    appearancePreference: 'system' as const,
    codeThemeDark: 'dracula' as const,
    codeThemeLight: 'github-light' as const,
    themePresetDark: 'tokyo-night' as const,
    themePresetLight: 'one-nord-light' as const
  }

  it('user cannot save theme preferences when a code theme is unsupported, then nothing is persisted', () => {
    const { handlers, appearancePreferences, event } = createHarness()

    // The invoke wrapper validates before delegating; in the running app the
    // validation error reaches the renderer as a rejected invoke either way.
    expect(() =>
      handlers.get(IpcChannel.Appearance_SetThemePreferences)?.(event, {
        ...themePreferences,
        codeThemeLight: 'unsupported'
      })
    ).toThrow('Invalid theme preferences')
    expect(appearancePreferences.setThemePreferences).not.toHaveBeenCalled()
  })
})
