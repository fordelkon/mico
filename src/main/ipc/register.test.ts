import type { ReadOptions } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServers } from '@main/ai/mcp'
import type { Memories } from '@main/ai/memory'
import { Models } from '@main/ai/models'
import type { SessionHost } from '@main/ai/session'
import { Workspaces } from '@main/ai/workspace'
import { ProviderDatabase } from '@main/data/providers/database'
import type { OpenExternalAppInput } from '@main/desktop/external-apps'
import type { AppearancePreferences } from '@main/desktop/settings/appearance'
import type { PreferencesStore } from '@main/desktop/settings/preferences'
import type { SystemSettings } from '@main/desktop/settings/system-settings'
import type { TaskScheduler } from '@main/desktop/tasks/scheduler'
import { type TerminalProcessHandle, WorkspaceTerminalManager } from '@main/desktop/terminal'
import type { DesktopActivity } from '@main/desktop/window/activity'
import type { MainWindow } from '@main/desktop/window/main-window'
import { SecretVault } from '@main/security/secret-vault'
import {
  IpcError,
  type IpcResult,
  type ModelReasoningCapabilities,
  type SubagentRunRecord,
  type SubagentStreamEvent,
  type TurnStreamEvent,
  unwrapIpcResult
} from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import type { ApprovalGrantsChangedEvent } from '@shared/ipc/schemas/approvals'
import type { ExternalAppDescriptor } from '@shared/ipc/schemas/external-apps'
import { PreferencesSchema } from '@shared/ipc/schemas/preferences'
import { SecretViewSchema } from '@shared/ipc/schemas/secrets'
import type { SkillImportDialogRequest } from '@shared/ipc/schemas/skill-settings'
import Database from 'better-sqlite3'
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { registerIpc } from './register'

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

function createHarness(
  options: {
    hasWindow?: boolean
    terminal?: WorkspaceTerminalManager
    secretVault?: Pick<SecretVault, 'manage'>
  } = {}
) {
  const rawHandlers = new Map<string, Handler>()
  const handlers = new Map<string, Handler>()
  const grantListeners = new Set<(event: ApprovalGrantsChangedEvent) => void>()
  const subagentListeners = new Set<(sessionId: string, event: SubagentStreamEvent) => void>()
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
    getSecretConsumers: vi.fn<Models['getSecretConsumers']>(() => []),
    invalidateCache: vi.fn<Models['invalidateCache']>(),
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
    getSessionCacheDiagnostics: vi.fn<SessionHost['sessions']['getSessionCacheDiagnostics']>(),
    getSessionContextProjections: vi.fn<SessionHost['sessions']['getSessionContextProjections']>(),
    getStepContextProjectionDetail:
      vi.fn<SessionHost['sessions']['getStepContextProjectionDetail']>(),
    readArtifactPreview: vi.fn<SessionHost['sessions']['readArtifactPreview']>(),
    getSessionPlanState: vi.fn<SessionHost['sessions']['getSessionPlanState']>(),
    toolRecovery: vi.fn<SessionHost['sessions']['toolRecovery']>(),
    getMemorySource: vi.fn<SessionHost['sessions']['getMemorySource']>(),
    updateFollowUps: vi.fn<SessionHost['sessions']['updateFollowUps']>(),
    renameSession: vi.fn<SessionHost['sessions']['renameSession']>()
  }
  const manageSession = vi.fn<SessionHost['manageSession']>()
  const governance = {
    updateExecutionModes: vi.fn<SessionHost['updateExecutionModes']>(),
    listApprovalGrants: vi.fn<SessionHost['listApprovalGrants']>(() => []),
    revokeApprovalGrant: vi.fn<SessionHost['revokeApprovalGrant']>(() => false),
    revokeAllApprovalGrants: vi.fn<SessionHost['revokeAllApprovalGrants']>(() => 0),
    getContainmentStatus: vi.fn<SessionHost['getContainmentStatus']>(() => ({
      backend: 'seatbelt',
      active: true,
      networkPolicy: 'deny'
    })),
    onApprovalGrantsChanged: vi.fn<SessionHost['onApprovalGrantsChanged']>((listener) => {
      grantListeners.add(listener)
      return () => {
        grantListeners.delete(listener)
      }
    }),
    emitGrantsChanged: (payload: ApprovalGrantsChangedEvent) => {
      for (const listener of Array.from(grantListeners)) listener(payload)
    }
  }
  const agents = {
    listSubagentRuns: vi.fn<SessionHost['listSubagentRuns']>(async () => []),
    getSubagentRunDetail: vi.fn<SessionHost['getSubagentRunDetail']>(),
    steerSubagent: vi.fn<SessionHost['steerSubagent']>(),
    wrapUpSubagent: vi.fn<SessionHost['wrapUpSubagent']>(),
    abortSubagent: vi.fn<SessionHost['abortSubagent']>(),
    resumeSubagent: vi.fn<SessionHost['resumeSubagent']>(),
    inspectSubagentWorktreeDiff: vi.fn<SessionHost['inspectSubagentWorktreeDiff']>(),
    mergeSubagentWorktree: vi.fn<SessionHost['mergeSubagentWorktree']>(),
    discardSubagentWorktree: vi.fn<SessionHost['discardSubagentWorktree']>(),
    subscribeSubagentEvents: vi.fn<SessionHost['subscribeSubagentEvents']>((listener) => {
      subagentListeners.add(listener)
      return () => {
        subagentListeners.delete(listener)
      }
    }),
    emitSubagentEvent: (sessionId: string, event: SubagentStreamEvent) => {
      for (const listener of Array.from(subagentListeners)) listener(sessionId, event)
    }
  }
  const sessionCompactor = {
    compact: vi.fn<SessionHost['agent']['compact']>(),
    cancel: vi.fn<SessionHost['agent']['cancelCompaction']>().mockResolvedValue(undefined)
  }
  const workspace = Object.assign(new Workspaces({ getUserDataPath: () => '/tmp/mico-test' }), {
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
    setDefaultProject: vi.fn<Workspaces['setDefaultProject']>(),
    listFiles: vi.fn<Workspaces['listFiles']>(),
    readFilePreview: vi.fn<Workspaces['readFilePreview']>(),
    gitChanges: vi.fn<Workspaces['gitChanges']>(),
    gitFileDiff: vi.fn<Workspaces['gitFileDiff']>()
  })
  const openPath = vi.fn<(fullPath: string) => Promise<string>>().mockResolvedValue('')
  const showItemInFolder = vi.fn<(fullPath: string) => void>()
  const externalApps = {
    list: vi.fn<() => Promise<readonly ExternalAppDescriptor[]>>().mockResolvedValue([]),
    open: vi.fn<(input: OpenExternalAppInput) => Promise<void>>().mockResolvedValue(undefined)
  }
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
  const mcpMarketplace = vi.fn<McpServers['marketplace']>()
  const mcpDisconnect = vi.fn<McpServers['disconnect']>()
  const mcpConsumers = vi.fn<McpServers['getSecretConsumers']>(() => [])
  const invalidateSecret = vi.fn<McpServers['invalidateSecret']>()
  const pickSkillImportSource = vi
    .fn<
      (
        window: BrowserWindow,
        kind?: SkillImportDialogRequest['kind']
      ) => Promise<string | undefined>
    >()
    .mockResolvedValue(undefined)
  const getSourceAnchor = vi.fn<Memories['getSourceAnchor']>()
  const defaultPreferences = PreferencesSchema.parse({
    desktop: {},
    agents: { mcp: { includeOnline: false } },
    workspace: {},
    skills: {}
  })
  const preferences = {
    get: () => defaultPreferences,
    update: vi.fn<PreferencesStore['update']>().mockResolvedValue(defaultPreferences),
    migrateLegacy: vi.fn<PreferencesStore['migrateLegacy']>().mockResolvedValue(defaultPreferences),
    patchDesktop: vi.fn<PreferencesStore['patchDesktop']>().mockResolvedValue(defaultPreferences)
  }
  const secretVaultManage = vi.fn<SecretVault['manage']>()
  const secretVault = options.secretVault ?? { manage: secretVaultManage }
  const terminal = options.terminal ?? {
    list: vi.fn<WorkspaceTerminalManager['list']>(() => []),
    create: vi.fn<WorkspaceTerminalManager['create']>(),
    attach: vi.fn<WorkspaceTerminalManager['attach']>(),
    write: vi.fn<WorkspaceTerminalManager['write']>(),
    resize: vi.fn<WorkspaceTerminalManager['resize']>(),
    kill: vi.fn<WorkspaceTerminalManager['kill']>(),
    restart: vi.fn<WorkspaceTerminalManager['restart']>(),
    subscribe: vi.fn<WorkspaceTerminalManager['subscribe']>(() => () => undefined)
  }
  registerIpc(
    {
      activity,
      tasks: { manage: vi.fn<TaskScheduler['manage']>() },
      terminal,
      secretVault,
      memories: { manage: vi.fn<Memories['manage']>(), getSourceAnchor },
      systemSettings: { manage: vi.fn<SystemSettings<BrowserWindow>['manage']>() },
      preferences,
      mcp: {
        getSecretConsumers: mcpConsumers,
        invalidateSecret,
        list: vi.fn<McpServers['list']>(),
        discover,
        save: vi.fn<McpServers['save']>(),
        remove: vi.fn<McpServers['remove']>(),
        marketplace: mcpMarketplace,
        disconnect: mcpDisconnect
      },
      mainWindow,
      appearancePreferences,
      models: provider,
      sessionHost: {
        manageSession,
        updateExecutionModes: governance.updateExecutionModes,
        listApprovalGrants: governance.listApprovalGrants,
        revokeApprovalGrant: governance.revokeApprovalGrant,
        revokeAllApprovalGrants: governance.revokeAllApprovalGrants,
        getContainmentStatus: governance.getContainmentStatus,
        onApprovalGrantsChanged: governance.onApprovalGrantsChanged,
        listSubagentRuns: agents.listSubagentRuns,
        getSubagentRunDetail: agents.getSubagentRunDetail,
        steerSubagent: agents.steerSubagent,
        wrapUpSubagent: agents.wrapUpSubagent,
        abortSubagent: agents.abortSubagent,
        resumeSubagent: agents.resumeSubagent,
        inspectSubagentWorktreeDiff: agents.inspectSubagentWorktreeDiff,
        mergeSubagentWorktree: agents.mergeSubagentWorktree,
        discardSubagentWorktree: agents.discardSubagentWorktree,
        subscribeSubagentEvents: agents.subscribeSubagentEvents,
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
      ipcMain: {
        handle: (channel, handler) => {
          rawHandlers.set(channel, handler)
          handlers.set(channel, (event, ...args) => {
            // SAFETY: registerInvokeChannels wraps every invoke response in an IpcResult<T> envelope.
            const outcome = handler(event, ...args) as
              | IpcResult<ReturnType<Handler>>
              | Promise<IpcResult<ReturnType<Handler>>>
            return outcome instanceof Promise
              ? outcome.then(unwrapIpcResult)
              : unwrapIpcResult(outcome)
          })
        }
      },
      confirmMcpProgram,
      // SAFETY: The chat handlers only use this value to establish a trusted calling window.
      getWindow: () => (options.hasWindow === false ? null : window),
      openPath,
      showItemInFolder,
      externalApps,
      pickDirectory: async () => undefined,
      pickSkillImportSource,
      pickCodeDocuments,
      openFile,
      stat
    }
  )

  return {
    activity,
    getSourceAnchor,
    confirmMcpProgram,
    discover,
    mcpMarketplace,
    mcpDisconnect,
    mcpConsumers,
    invalidateSecret,
    pickSkillImportSource,
    preferences,
    secretVaultManage,
    externalApps,
    turnExecutor,
    modelProfile,
    handlers,
    rawHandlers,
    mainWindow,
    appearancePreferences,
    provider,
    session,
    governance,
    agents,
    sessionCompactor,
    openPath,
    showItemInFolder,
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
  const goneListeners: Array<() => void> = []
  const navigationListeners: Array<
    (details: { isMainFrame: boolean; isSameDocument: boolean }) => void
  > = []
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
    >((event, listener) => {
      if (event === 'render-process-gone') {
        goneListeners.push(() => listener({ isMainFrame: true, isSameDocument: false }))
      }
      if (event === 'did-start-navigation') {
        navigationListeners.push(listener)
      }
    }),
    send: vi.fn<(channel: string, ...args: unknown[]) => void>()
  }
  const invokingFrame = isMainFrame ? sender.mainFrame : {}

  // SAFETY: The handlers exercise only sender identity, sender frame identity, and fake event methods.
  const event = Object.assign(Object.create(null) as IpcMainInvokeEvent, {
    sender,
    senderFrame: invokingFrame
  })

  return { destroyedListeners, event, goneListeners, navigationListeners, sender, trusted }
}

const startTurnRequest = {
  sessionId: 'session-1',
  requestId: 'request-1',
  userMessage: { role: 'user', parts: [{ type: 'text', text: 'Hello' }] }
}

describe('Memory source lookup', () => {
  it('user opens a memory citation when its version exists, then only a host-resolved event may be read', () => {
    const { getSourceAnchor, handlers, event, session } = createHarness()
    const lookup = handlers.get(IpcChannel.Memory_Source)
    const identity = { scope: 'user', key: 'project-language', revision: 2 }
    expect(() =>
      lookup?.(event, { ...identity, sessionId: 'unrelated', sourceEventSeq: 11 })
    ).toThrow('Invalid request for memory:source')
    expect(getSourceAnchor).not.toHaveBeenCalled()
    getSourceAnchor.mockReturnValueOnce(null)
    expect(lookup?.(event, identity)).toBeNull()
    expect(session.getMemorySource).not.toHaveBeenCalled()
    getSourceAnchor.mockReturnValue({ sessionId: 'original', sourceEventSeq: 4 })
    session.getMemorySource.mockReturnValue(null)
    expect(lookup?.(event, identity)).toBeNull()
    expect(session.getMemorySource).toHaveBeenCalledWith(
      { sessionId: 'original', sourceEventSeq: 4 },
      null
    )
  })
})

describe('MCP discovery', () => {
  it('user cancels when discovering tools, then only the matching request stops', async () => {
    const { handlers, event, discover } = createHarness()
    const requestId = crypto.randomUUID()
    const pending = Promise.withResolvers<Awaited<ReturnType<McpServers['discover']>>>()
    discover.mockReturnValue(pending.promise)
    const opening = handlers.get(IpcChannel.Mcp_Discover)?.(event, {
      id: crypto.randomUUID(),
      requestId,
      name: 'Remote',
      transport: 'http',
      url: 'https://example.com/mcp',
      allowedTools: [],
      enabled: false
    })
    await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce())
    const signal = discover.mock.calls[0][1]
    const cancel = handlers.get(IpcChannel.Mcp_CancelDiscovery)
    await cancel?.(event, crypto.randomUUID())
    expect(signal?.aborted).toBe(false)
    await cancel?.(event, requestId)
    expect(signal?.aborted).toBe(true)
    pending.reject(new Error('Stopped'))
    await expect(opening).resolves.toBeNull()
  })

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

  it('user opens the MCP marketplace when refreshing, then main delegates and returns presets', async () => {
    const { handlers, event, mcpMarketplace } = createHarness()
    const payload = {
      servers: [],
      source: 'builtin' as const,
      fetchedAt: '2026-12-25T00:00:00.000Z',
      availableRuntimes: { npx: true, uvx: false, docker: false, node: true, python3: true }
    }
    mcpMarketplace.mockResolvedValue(payload)

    await expect(
      handlers.get(IpcChannel.Mcp_Marketplace)?.(event, { refresh: true, includeOnline: true })
    ).resolves.toEqual(payload)
    expect(mcpMarketplace).toHaveBeenCalledWith({ refresh: true, includeOnline: false })
  })

  it('user disconnects an active MCP server when requested, then main evicts it and returns updated list', async () => {
    const { handlers, event, mcpDisconnect } = createHarness()
    const id = crypto.randomUUID()
    mcpDisconnect.mockResolvedValue([])

    await expect(handlers.get(IpcChannel.Mcp_Disconnect)?.(event, id)).resolves.toEqual([])
    expect(mcpDisconnect).toHaveBeenCalledWith(id)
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

  it('user opens a skill file via IPC when resolved as a file, then main reveals it in the file manager', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-ipc-skill-open-'))
    try {
      const skillDir = join(root, '.agents', 'skills', 'demo-skill')
      const skillFile = join(skillDir, 'SKILL.md')
      await mkdir(skillDir, { recursive: true })
      await writeFile(skillFile, '---\nname: demo-skill\ndescription: Demo skill\n---\nBody')
      const { handlers, event, workspace, showItemInFolder, openPath } = createHarness()
      workspace.getProjectContext.mockReturnValue({
        kind: 'project',
        projectId: 'registered',
        rootPath: root
      })

      await handlers.get(IpcChannel.Skills_OpenFolder)?.(event, {
        projectId: 'registered',
        skillId: 'project-agents:demo-skill'
      })
      expect(showItemInFolder).toHaveBeenCalledWith(expect.stringContaining('demo-skill'))
      expect(openPath).not.toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('user cancels or picks a file or folder when importing a skill, then kind forwards to the picker', async () => {
    const { handlers, event, window, pickSkillImportSource } = createHarness()
    pickSkillImportSource.mockResolvedValue(undefined)

    await expect(
      handlers.get(IpcChannel.Skills_ImportFromDialog)?.(event, { projectId: 'registered' })
    ).resolves.toBeNull()
    expect(pickSkillImportSource).toHaveBeenNthCalledWith(1, window, undefined)

    await expect(
      handlers.get(IpcChannel.Skills_ImportFromDialog)?.(event, {
        projectId: 'registered',
        kind: 'file'
      })
    ).resolves.toBeNull()
    expect(pickSkillImportSource).toHaveBeenNthCalledWith(2, window, 'file')

    await expect(
      handlers.get(IpcChannel.Skills_ImportFromDialog)?.(event, {
        projectId: 'registered',
        kind: 'folder'
      })
    ).resolves.toBeNull()
    expect(pickSkillImportSource).toHaveBeenNthCalledWith(3, window, 'folder')
  })

  it('user lists, validates, saves, and deletes a skill through IPC when editing in settings, then full lifecycle succeeds', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-ipc-skill-crud-'))
    try {
      const { handlers, event, workspace } = createHarness()
      workspace.getProjectContext.mockReturnValue({
        kind: 'project',
        projectId: 'registered',
        rootPath: root
      })

      const sources: unknown = await handlers.get(IpcChannel.Skills_ListSources)?.(event, {
        projectId: 'registered'
      })
      expect(sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: 'project-agents', writable: true })
        ])
      )

      const content =
        '---\nname: ipc-demo-skill\ndescription: Use when reviewing IPC contracts. Do not use for unrelated UI styling.\n---\n# IPC Demo\nCheck schemas.'
      const validation: unknown = await handlers.get(IpcChannel.Skills_Validate)?.(event, {
        projectId: 'registered',
        name: 'ipc-demo-skill',
        content
      })
      expect(validation).toMatchObject({ valid: true, trustGrade: 'SAFE' })

      const saved: unknown = await handlers.get(IpcChannel.Skills_Save)?.(event, {
        projectId: 'registered',
        source: 'project-agents',
        name: 'ipc-demo-skill',
        content
      })
      expect(saved).toMatchObject({ skillId: 'project-agents:ipc-demo-skill', trustGrade: 'SAFE' })

      await expect(
        handlers.get(IpcChannel.Skills_Delete)?.(event, {
          projectId: 'registered',
          skillId: 'project-agents:ipc-demo-skill'
        })
      ).resolves.toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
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
    const { modelProfile, preferences, handlers, event } = createHarness()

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
    expect(preferences.patchDesktop).toHaveBeenCalledOnce()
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

  it('user lists external apps when invoking IPC, then detected descriptors return through the contract', async () => {
    const { handlers, externalApps, event } = createHarness()
    const detected: readonly ExternalAppDescriptor[] = [
      { id: 'terminal', name: 'Terminal', category: 'terminal' },
      { id: 'vscode', name: 'VS Code', category: 'editor' },
      { id: 'file-manager', name: 'Finder', category: 'file-manager' }
    ]
    externalApps.list.mockResolvedValue(detected)

    await expect(
      handlers.get(IpcChannel.Workspaces_ListExternalApps)?.(event, undefined)
    ).resolves.toEqual({ apps: detected })
    expect(externalApps.list).toHaveBeenCalledOnce()
  })

  it('user opens a workspace root or contained file externally when paths are valid, then escapes are blocked before launch', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'mico-open-external-'))
    try {
      const root = join(parent, 'repo')
      const outside = join(parent, 'outside.txt')
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'src', 'app.ts'), 'export const ok = true\n')
      await writeFile(outside, 'secret')
      await symlink(outside, join(root, 'escape.txt'))
      await symlink(join(parent, 'missing.txt'), join(root, 'dangling.txt'))

      const realRoot = await realpath(root)
      const { handlers, externalApps, workspace, event } = createHarness()
      workspace.getProjectContext.mockReturnValue({
        kind: 'project',
        projectId: 'project-1',
        rootPath: root
      })

      await expect(
        handlers.get(IpcChannel.Workspaces_OpenExternal)?.(event, {
          projectId: 'project-1',
          appId: 'terminal'
        })
      ).resolves.toBeUndefined()
      expect(externalApps.open).toHaveBeenNthCalledWith(1, {
        rootPath: realRoot,
        targetPath: realRoot,
        isFile: false,
        appId: 'terminal'
      })

      await expect(
        handlers.get(IpcChannel.Workspaces_OpenExternal)?.(event, {
          projectId: 'project-1',
          appId: 'vscode',
          relativePath: 'src/app.ts'
        })
      ).resolves.toBeUndefined()
      expect(externalApps.open).toHaveBeenNthCalledWith(2, {
        rootPath: realRoot,
        targetPath: join(realRoot, 'src', 'app.ts'),
        isFile: true,
        appId: 'vscode'
      })

      for (const [badPath, expectedError] of [
        ['../outside.txt', /escapes workspace root/],
        ['/etc/passwd', /must be relative/],
        ['escape.txt', /escapes workspace root/],
        ['dangling.txt', /ENOENT/]
      ] as const) {
        await expect(
          handlers.get(IpcChannel.Workspaces_OpenExternal)?.(event, {
            projectId: 'project-1',
            appId: 'vscode',
            relativePath: badPath
          })
        ).rejects.toThrow(expectedError)
      }
      expect(externalApps.open).toHaveBeenCalledTimes(2)
    } finally {
      await rm(parent, { recursive: true, force: true })
    }
  })

  it.each([
    { projectId: 'project-1', appId: 'bash' },
    { projectId: '', appId: 'vscode' },
    { projectId: 'project-1', appId: 'vscode', relativePath: '   ' },
    { projectId: 'project-1', appId: 'vscode', extra: true }
  ])(
    'user submits an invalid external launch request when invoking IPC, then it rejects without launching',
    (invalidRequest) => {
      const { handlers, externalApps, workspace, event } = createHarness()

      expect(() =>
        handlers.get(IpcChannel.Workspaces_OpenExternal)?.(event, invalidRequest)
      ).toThrow('Invalid external app launch request')
      expect(workspace.getProjectContext).not.toHaveBeenCalled()
      expect(externalApps.open).not.toHaveBeenCalled()
    }
  )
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

  it('user requests session context projections when input is valid, then IPC validates and delegates to the session owner', async () => {
    const { handlers, session, event } = createHarness()
    const overview = {
      sessionId: 'session-1',
      diagnostics: {
        sessionId: 'session-1',
        turns: 1,
        runs: 1,
        failedRuns: 0,
        interruptedRuns: 0,
        cancelledRuns: 0,
        modelSteps: 1,
        toolCalls: 0,
        toolSuccesses: 0,
        toolFailures: 0,
        updatesReceived: 0,
        updatesApplied: 0,
        checkpoints: 0,
        compactionNotices: 0,
        recent: []
      },
      steps: []
    }
    session.getSessionContextProjections.mockReturnValue(overview)
    session.getStepContextProjectionDetail.mockReturnValue(null)

    await expect(
      Promise.resolve(handlers.get(IpcChannel.Sessions_ContextProjections)?.(event, 'session-1'))
    ).resolves.toEqual(overview)
    expect(session.getSessionContextProjections).toHaveBeenCalledWith('session-1')

    await expect(
      Promise.resolve(
        handlers.get(IpcChannel.Sessions_ContextProjectionDetail)?.(event, {
          sessionId: 'session-1',
          runId: 'run-1',
          stepIndex: 1
        })
      )
    ).resolves.toBeNull()
    expect(session.getStepContextProjectionDetail).toHaveBeenCalledWith({
      sessionId: 'session-1',
      runId: 'run-1',
      stepIndex: 1
    })

    expect(() =>
      handlers.get(IpcChannel.Sessions_ContextProjectionDetail)?.(event, {
        sessionId: 'session-1',
        runId: 'run-1',
        stepIndex: 0
      })
    ).toThrow('Invalid context projection request')

    const artifactPreview = {
      handle: 'abcdef0123456789abcdef01',
      text: 'Redacted [REDACTED_SECRET]',
      rawBytes: 42,
      truncated: false,
      redactedSecretsCount: 1
    }
    session.readArtifactPreview.mockReturnValueOnce(artifactPreview).mockReturnValueOnce(null)

    await expect(
      Promise.resolve(
        handlers.get(IpcChannel.Sessions_ReadArtifactPreview)?.(event, {
          sessionId: 'session-1',
          handle: 'abcdef0123456789abcdef01'
        })
      )
    ).resolves.toEqual(artifactPreview)
    expect(session.readArtifactPreview).toHaveBeenCalledWith({
      sessionId: 'session-1',
      handle: 'abcdef0123456789abcdef01'
    })

    await expect(
      Promise.resolve(
        handlers.get(IpcChannel.Sessions_ReadArtifactPreview)?.(event, {
          sessionId: 'session-1',
          handle: 'missing-handle'
        })
      )
    ).resolves.toBeNull()

    expect(() =>
      handlers.get(IpcChannel.Sessions_ReadArtifactPreview)?.(event, {
        sessionId: 'session-1',
        handle: '   '
      })
    ).toThrow('Invalid artifact preview request')
  })

  it('user requests session plan state and workspace inspector views when inputs are valid, then IPC delegates cleanly', async () => {
    const { handlers, session, workspace, event } = createHarness()
    const planState = {
      sessionId: 'session-1',
      taskGraph: { graphRevision: 1, nodes: [] },
      taskProgress: null,
      constraints: [],
      folds: [],
      taint: { privateDataRead: false, untrustedExternalIngested: false }
    }
    session.getSessionPlanState.mockReturnValue(planState)
    workspace.listFiles.mockResolvedValue({ projectId: 'project-1', entries: [], truncated: false })
    workspace.readFilePreview.mockResolvedValue({
      path: 'README.md',
      text: '# Hello',
      rawBytes: 7,
      truncated: false,
      isBinary: false,
      redactedSecretsCount: 0,
      language: 'md'
    })
    workspace.gitChanges.mockResolvedValue({
      projectId: 'project-1',
      isGitRepo: true,
      branch: 'main',
      files: [],
      truncated: false
    })
    workspace.gitFileDiff.mockResolvedValue({
      path: 'README.md',
      diff: '@@ -1 +1 @@\n-old\n+new',
      truncated: false,
      isBinary: false,
      redactedSecretsCount: 0
    })

    await expect(
      Promise.resolve(handlers.get(IpcChannel.Sessions_PlanState)?.(event, 'session-1'))
    ).resolves.toEqual(planState)
    expect(session.getSessionPlanState).toHaveBeenCalledWith('session-1')

    await expect(
      handlers.get(IpcChannel.Workspaces_ListFiles)?.(event, 'project-1')
    ).resolves.toMatchObject({ projectId: 'project-1', entries: [] })
    await handlers.get(IpcChannel.Workspaces_ListFiles)?.(event, {
      projectId: 'project-1',
      query: '  deep.ts ',
      paths: ['src/deep.ts']
    })
    expect(workspace.listFiles).toHaveBeenLastCalledWith('project-1', {
      query: 'deep.ts',
      paths: ['src/deep.ts']
    })
    expect(() =>
      handlers.get(IpcChannel.Workspaces_ListFiles)?.(event, {
        projectId: 'project-1',
        maxDepth: 100
      })
    ).toThrow('Invalid workspace project ID')
    await expect(
      handlers.get(IpcChannel.Workspaces_ReadFilePreview)?.(event, {
        projectId: 'project-1',
        relativePath: 'README.md'
      })
    ).resolves.toMatchObject({ path: 'README.md', text: '# Hello' })
    await expect(
      handlers.get(IpcChannel.Workspaces_GitChanges)?.(event, 'project-1')
    ).resolves.toMatchObject({ isGitRepo: true, branch: 'main' })
    await expect(
      handlers.get(IpcChannel.Workspaces_GitFileDiff)?.(event, {
        projectId: 'project-1',
        relativePath: 'README.md'
      })
    ).resolves.toMatchObject({ path: 'README.md' })

    expect(() =>
      handlers.get(IpcChannel.Workspaces_ReadFilePreview)?.(event, {
        projectId: 'project-1',
        relativePath: '   '
      })
    ).toThrow('Invalid workspace file preview request')
  })
})

describe('registerIpc terminal handlers', () => {
  function createTerminalFixture() {
    const spawned: Array<{
      readonly cwd: string
      readonly cols: number
      readonly rows: number
      readonly writes: string[]
      readonly resizes: Array<{ readonly cols: number; readonly rows: number }>
      readonly emitData: (chunk: string) => void
      readonly emitExit: (exitCode: number | null) => void
      killCount: number
    }> = []

    let idCounter = 1
    const terminal = new WorkspaceTerminalManager({
      platform: 'darwin',
      flushIntervalMs: 0,
      flushMaxChars: 1,
      createId: () => `term-${idCounter++}`,
      now: () => 1_700_000_000_000,
      processFactory: (input): TerminalProcessHandle => {
        const dataListeners = new Set<(chunk: string) => void>()
        const exitListeners = new Set<(exitCode: number | null) => void>()
        const writes: string[] = []
        const resizes: Array<{ readonly cols: number; readonly rows: number }> = []
        const record = {
          cwd: input.cwd,
          cols: input.cols,
          rows: input.rows,
          writes,
          resizes,
          killCount: 0,
          emitData: (chunk: string) => {
            for (const listener of Array.from(dataListeners)) listener(chunk)
          },
          emitExit: (exitCode: number | null) => {
            for (const listener of Array.from(exitListeners)) listener(exitCode)
          }
        }
        spawned.push(record)
        return {
          write: (data) => record.writes.push(data),
          resize: (cols, rows) => record.resizes.push({ cols, rows }),
          kill: () => {
            record.killCount += 1
          },
          onData: (listener) => {
            dataListeners.add(listener)
            return () => dataListeners.delete(listener)
          },
          onExit: (listener) => {
            exitListeners.add(listener)
            return () => exitListeners.delete(listener)
          }
        }
      }
    })

    return { spawned, terminal }
  }

  it('user creates, lists, attaches, writes, resizes, restarts, and kills a terminal when IPC is invoked, then cwd comes from active workspace', () => {
    const { spawned, terminal } = createTerminalFixture()
    const { handlers, workspace } = createHarness({ terminal })
    const { event, sender } = createEvent({ id: 77 })

    workspace.getActiveProjectContext.mockReturnValue({
      kind: 'project',
      projectId: 'project-1',
      rootPath: '/workspaces/project-1'
    })

    expect(handlers.get(IpcChannel.Terminal_List)?.(event, 'project-1')).toEqual({ sessions: [] })

    const created = handlers.get(IpcChannel.Terminal_Create)?.(event, {
      projectId: 'project-1',
      name: 'Main Shell',
      cols: 100,
      rows: 30
    })

    expect(workspace.getActiveProjectContext).toHaveBeenCalledWith('project-1')
    expect(spawned[0]?.cwd).toBe('/workspaces/project-1')
    expect(created).toEqual({
      session: {
        id: 'term-1',
        projectId: 'project-1',
        name: 'Main Shell',
        status: 'connected',
        exitCode: null,
        createdAt: 1_700_000_000_000
      },
      scrollback: ''
    })

    expect(handlers.get(IpcChannel.Terminal_List)?.(event, 'project-1')).toEqual({
      sessions: [
        {
          id: 'term-1',
          projectId: 'project-1',
          name: 'Main Shell',
          status: 'connected',
          exitCode: null,
          createdAt: 1_700_000_000_000
        }
      ]
    })

    handlers.get(IpcChannel.Terminal_Write)?.(event, {
      sessionId: 'term-1',
      data: 'pwd\n'
    })
    handlers.get(IpcChannel.Terminal_Resize)?.(event, {
      sessionId: 'term-1',
      cols: 132,
      rows: 42
    })
    expect(spawned[0]?.writes).toEqual(['pwd\n'])
    expect(spawned[0]?.resizes).toEqual([{ cols: 132, rows: 42 }])

    spawned[0]?.emitData('/workspaces/project-1\r\n')
    expect(sender.send).toHaveBeenCalledTimes(1)
    expect(sender.send).toHaveBeenCalledWith(IpcChannel.Terminal_Event, {
      type: 'data',
      sessionId: 'term-1',
      data: '/workspaces/project-1\r\n'
    })

    expect(handlers.get(IpcChannel.Terminal_Attach)?.(event, 'term-1')).toEqual({
      session: expect.objectContaining({ id: 'term-1', status: 'connected' }),
      scrollback: '/workspaces/project-1\r\n'
    })

    const restarted = handlers.get(IpcChannel.Terminal_Restart)?.(event, 'term-1')
    expect(spawned[0]?.killCount).toBe(1)
    expect(spawned[1]?.cwd).toBe('/workspaces/project-1')
    expect(restarted).toEqual({
      session: expect.objectContaining({ id: 'term-1', status: 'connected', exitCode: null }),
      scrollback: ''
    })

    spawned[1]?.emitExit(0)
    expect(sender.send).toHaveBeenLastCalledWith(IpcChannel.Terminal_Event, {
      type: 'exit',
      sessionId: 'term-1',
      exitCode: 0
    })

    handlers.get(IpcChannel.Terminal_Kill)?.(event, 'term-1')
    expect(handlers.get(IpcChannel.Terminal_List)?.(event, 'project-1')).toEqual({ sessions: [] })
  })

  it('user navigates or destroys a window when subscribed to terminal events, then event forwarding detaches cleanly', () => {
    const { spawned, terminal } = createTerminalFixture()
    const { handlers, workspace } = createHarness({ terminal })
    const { event, sender, navigationListeners, destroyedListeners } = createEvent({ id: 88 })

    workspace.getActiveProjectContext.mockReturnValue({
      kind: 'project',
      projectId: 'project-1',
      rootPath: '/workspaces/project-1'
    })

    handlers.get(IpcChannel.Terminal_Create)?.(event, { projectId: 'project-1' })
    spawned[0]?.emitData('live-1')
    expect(sender.send).toHaveBeenCalledTimes(1)

    // Same-document navigation must keep the subscription alive.
    for (const listener of navigationListeners) {
      listener({ isMainFrame: true, isSameDocument: true })
    }
    spawned[0]?.emitData('live-2')
    expect(sender.send).toHaveBeenCalledTimes(2)

    // Cross-document navigation detaches the old sender subscription.
    for (const listener of navigationListeners) {
      listener({ isMainFrame: true, isSameDocument: false })
    }
    spawned[0]?.emitData('dropped-after-nav')
    expect(sender.send).toHaveBeenCalledTimes(2)

    // Re-attaching after reload subscribes again once, and destroyed detaches permanently.
    handlers.get(IpcChannel.Terminal_Attach)?.(event, 'term-1')
    spawned[0]?.emitData('live-after-reload')
    expect(sender.send).toHaveBeenCalledTimes(3)

    for (const listener of destroyedListeners) {
      listener()
    }
    spawned[0]?.emitData('dropped-after-destroy')
    expect(sender.send).toHaveBeenCalledTimes(3)
  })

  it.each([
    [IpcChannel.Terminal_List, '', 'Invalid workspace project ID'],
    [
      IpcChannel.Terminal_Create,
      { projectId: 'project-1', cwd: '/etc' },
      'Invalid terminal create request'
    ],
    [
      IpcChannel.Terminal_Create,
      { projectId: 'project-1', cols: 1 },
      'Invalid terminal create request'
    ],
    [IpcChannel.Terminal_Attach, '   ', 'Invalid terminal session ID'],
    [
      IpcChannel.Terminal_Write,
      { sessionId: 'term-1', data: 'a'.repeat(65_537) },
      'Invalid terminal write request'
    ],
    [
      IpcChannel.Terminal_Resize,
      { sessionId: 'term-1', cols: 500, rows: 30 },
      'Invalid terminal resize request'
    ],
    [IpcChannel.Terminal_Kill, '', 'Invalid terminal session ID'],
    [IpcChannel.Terminal_Restart, '', 'Invalid terminal session ID']
  ])(
    'user submits malformed payload when calling %s, then IPC validation rejects it',
    (channel, payload, expectedError) => {
      const { terminal } = createTerminalFixture()
      const { handlers, workspace, event } = createHarness({ terminal })

      expect(() => handlers.get(channel)?.(event, payload)).toThrow(expectedError)
      expect(workspace.getActiveProjectContext).not.toHaveBeenCalled()
    }
  )

  it('user shares one window between chat turns and terminal streams when tearing down, then sender listeners register once', () => {
    const { spawned, terminal } = createTerminalFixture()
    const { handlers, turnExecutor, workspace } = createHarness({ terminal })
    const { event, sender, destroyedListeners } = createEvent({ id: 91 })

    workspace.getActiveProjectContext.mockReturnValue({
      kind: 'project',
      projectId: 'project-1',
      rootPath: '/workspaces/project-1'
    })

    handlers.get(IpcChannel.Chat_StartTurn)?.(event, startTurnRequest)
    handlers.get(IpcChannel.Terminal_Create)?.(event, { projectId: 'project-1' })

    // RendererSenderGate owns lifecycle hooks once per sender across both domains.
    expect(sender.on).toHaveBeenCalledTimes(2)
    expect(sender.once).toHaveBeenCalledTimes(1)

    for (const listener of destroyedListeners) listener()
    expect(turnExecutor.abortAllTurns).toHaveBeenCalledWith('91')
    spawned[0]?.emitData('after-destroy')
    expect(sender.send).not.toHaveBeenCalled()
  })
})

describe('registerIpc structured envelopes, secrets fail-closed, and stream coalescing', () => {
  it('user invokes IPC channels directly when validating envelopes, then ok and structured error codes return without throwing', async () => {
    const { rawHandlers, mainWindow, secretVaultManage } = createHarness()
    const { event } = createEvent({ id: 99 })

    expect(rawHandlers.get(IpcChannel.WindowControls_IsFocused)?.(event)).toEqual({
      ok: true,
      data: true
    })
    expect(rawHandlers.get(IpcChannel.Sessions_Load)?.(event, '')).toEqual({
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'Invalid session ID' }
    })
    expect(rawHandlers.get(IpcChannel.Chat_GetCapabilities)?.(event)).toEqual({
      ok: false,
      error: {
        code: 'INVALID_OUTPUT',
        message: `Invalid response for ${IpcChannel.Chat_GetCapabilities}. Restart the application and try again.`
      }
    })
    secretVaultManage.mockImplementationOnce(() => {
      throw new IpcError('UNAVAILABLE', 'Secret vault is unavailable.')
    })
    expect(rawHandlers.get(IpcChannel.Secrets_Manage)?.(event, { action: 'list' })).toEqual({
      ok: false,
      error: { code: 'UNAVAILABLE', message: 'Secret vault is unavailable.' }
    })

    mainWindow.isTrustedRendererUrl.mockReturnValue(false)
    expect(rawHandlers.get(IpcChannel.WindowControls_IsFocused)?.(event)).toEqual({
      ok: false,
      error: { code: 'UNTRUSTED_SENDER', message: 'Untrusted IPC sender' }
    })
  })

  it('user rotates a shared secret when both services use it, then both caches refresh and consumers stay visible', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mico-ipc-vault-'))
    try {
      // Use a temporary vault with a stand-in for the OS keychain.
      const secretVault = new SecretVault({
        secretsFile: join(dir, 'secrets.json'),
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(value),
        decryptString: (buffer) => buffer.toString()
      })
      const { handlers, event, provider, mcpConsumers, invalidateSecret } = createHarness({
        secretVault
      })
      const manage = handlers.get(IpcChannel.Secrets_Manage)!
      const save = { action: 'save', name: 'SHARED', value: 'sample-one' }
      const { entries } = SecretViewSchema.parse(await manage(event, save))
      const { id } = entries[0]
      const model = { kind: 'provider', id: 'model-1', name: 'Provider' } as const
      const server = { kind: 'mcp', id: 'server-1', name: 'Server' } as const
      provider.getSecretConsumers.mockImplementation((key) => (key === id ? [model] : []))
      mcpConsumers.mockImplementation((key) => (key === id ? [server] : []))
      expect(provider.invalidateCache).toHaveBeenCalledOnce()
      expect(invalidateSecret.mock.calls).toEqual([[id]])

      await manage(event, { ...save, id, value: 'sample-two' })
      expect(secretVault.resolve(id)).toBe('sample-two')
      expect(provider.invalidateCache).toHaveBeenCalledTimes(2)
      expect(invalidateSecret.mock.calls).toEqual([[id], [id]])
      const listed = SecretViewSchema.parse(await manage(event, { action: 'list' }))
      expect(listed.entries).toMatchObject([{ id, usedBy: [model, server] }])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('user streams high-frequency text deltas during a chat turn when within 16ms, then IPC coalesces deltas and flushes before finish', () => {
    vi.useFakeTimers()
    try {
      const { turnExecutor, handlers } = createHarness()
      const { event, sender } = createEvent({ id: 95 })
      let emit: ((item: TurnStreamEvent) => void) | undefined
      turnExecutor.startTurn.mockImplementation((_input, sink) => {
        emit = sink
      })

      handlers.get(IpcChannel.Chat_StartTurn)?.(event, startTurnRequest)
      emit?.({
        type: 'chunk',
        requestId: 'request-1',
        chunk: { type: 'text-delta', id: 'part-1', delta: 'Hello ' }
      })
      emit?.({
        type: 'chunk',
        requestId: 'request-1',
        chunk: { type: 'text-delta', id: 'part-1', delta: 'Mico' }
      })
      expect(sender.send).not.toHaveBeenCalled()

      vi.advanceTimersByTime(16)
      expect(sender.send).toHaveBeenCalledTimes(1)
      expect(sender.send).toHaveBeenCalledWith(IpcChannel.Chat_TurnEvent, {
        type: 'chunk',
        requestId: 'request-1',
        chunk: { type: 'text-delta', id: 'part-1', delta: 'Hello Mico' }
      })

      emit?.({
        type: 'chunk',
        requestId: 'request-1',
        chunk: { type: 'text-delta', id: 'part-1', delta: '!' }
      })
      emit?.({ type: 'finish', requestId: 'request-1' })

      expect(sender.send).toHaveBeenNthCalledWith(2, IpcChannel.Chat_TurnEvent, {
        type: 'chunk',
        requestId: 'request-1',
        chunk: { type: 'text-delta', id: 'part-1', delta: '!' }
      })
      expect(sender.send).toHaveBeenNthCalledWith(3, IpcChannel.Chat_TurnEvent, {
        type: 'finish',
        requestId: 'request-1'
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('user updates session execution modes and starts turns with modes when calling IPC, then valid modes forward and empty patches reject', () => {
    const { handlers, session, governance, turnExecutor, event } = createHarness()
    const summary = {
      id: 'session-1',
      title: 'Auto session',
      projectId: 'default',
      cwd: '/workspaces/default',
      defaultProfile: null,
      sandboxMode: 'workspace-write' as const,
      approvalMode: 'auto' as const,
      createdAt: 1,
      updatedAt: 2,
      lastActivityAt: 2
    }
    session.createSession.mockReturnValue(summary)
    governance.updateExecutionModes.mockReturnValue(summary)

    expect(
      handlers.get(IpcChannel.Sessions_Create)?.(event, {
        title: 'Auto session',
        sandboxMode: 'workspace-write',
        approvalMode: 'auto'
      })
    ).toEqual(summary)
    expect(session.createSession).toHaveBeenCalledWith({
      title: 'Auto session',
      defaultProfile: null,
      projectId: 'default',
      cwd: '/workspaces/default',
      sandboxMode: 'workspace-write',
      approvalMode: 'auto'
    })

    expect(
      handlers.get(IpcChannel.Sessions_SetExecutionModes)?.(event, {
        sessionId: 'session-1',
        approvalMode: 'auto'
      })
    ).toEqual(summary)
    expect(governance.updateExecutionModes).toHaveBeenCalledWith('session-1', {
      approvalMode: 'auto'
    })

    expect(() =>
      handlers.get(IpcChannel.Sessions_SetExecutionModes)?.(event, { sessionId: 'session-1' })
    ).toThrow('Invalid session execution modes')

    handlers.get(IpcChannel.Chat_StartTurn)?.(event, {
      ...startTurnRequest,
      sandboxMode: 'read-only',
      approvalMode: 'plan'
    })
    expect(turnExecutor.startTurn).toHaveBeenCalledWith(
      {
        ownerId: '42',
        request: expect.objectContaining({
          sessionId: 'session-1',
          sandboxMode: 'read-only',
          approvalMode: 'plan'
        })
      },
      expect.any(Function),
      expect.any(Function)
    )
  })

  it('user lists, revokes, and observes approval grants over IPC when window navigates or closes, then push events forward and detach cleanly', () => {
    const { handlers, governance } = createHarness()
    const { event, sender, navigationListeners, destroyedListeners } = createEvent({ id: 108 })

    const grant = {
      id: 'grant-1',
      scope: 'session' as const,
      matcherKind: 'file_dir' as const,
      matcherValue: 'src',
      createdAt: 1000,
      sessionId: 'session-1'
    }
    governance.listApprovalGrants.mockReturnValue([grant])
    governance.revokeApprovalGrant.mockReturnValue(true)
    governance.revokeAllApprovalGrants.mockReturnValue(2)

    expect(
      handlers.get(IpcChannel.Approvals_ListGrants)?.(event, { sessionId: 'session-1' })
    ).toEqual([grant])
    expect(
      handlers.get(IpcChannel.Approvals_RevokeGrant)?.(event, {
        grantId: 'grant-1',
        reason: 'manual'
      })
    ).toEqual({ revoked: true })
    expect(
      handlers.get(IpcChannel.Approvals_RevokeAllGrants)?.(event, {
        sessionId: 'session-1',
        scope: 'session'
      })
    ).toEqual({ revokedCount: 2 })
    expect(handlers.get(IpcChannel.Approvals_GetContainmentStatus)?.(event, undefined)).toEqual({
      backend: 'seatbelt',
      active: true,
      networkPolicy: 'deny'
    })

    // Subscription registers lazily once per sender.
    expect(governance.onApprovalGrantsChanged).toHaveBeenCalledTimes(1)

    governance.emitGrantsChanged({
      sessionId: 'session-1',
      projectId: null,
      reason: 'created'
    })
    expect(sender.send).toHaveBeenCalledTimes(1)
    expect(sender.send).toHaveBeenCalledWith(IpcChannel.Approvals_GrantsChanged, {
      sessionId: 'session-1',
      projectId: null,
      reason: 'created'
    })

    // Cross-document navigation detaches the per-sender push subscription.
    for (const listener of navigationListeners) {
      listener({ isMainFrame: true, isSameDocument: false })
    }
    governance.emitGrantsChanged({
      sessionId: 'session-1',
      projectId: null,
      reason: 'revoked'
    })
    expect(sender.send).toHaveBeenCalledTimes(1)

    // Re-querying re-subscribes and destroy cleans up permanently.
    handlers.get(IpcChannel.Approvals_ListGrants)?.(event, undefined)
    expect(governance.onApprovalGrantsChanged).toHaveBeenCalledTimes(2)
    for (const listener of destroyedListeners) listener()
    governance.emitGrantsChanged({
      sessionId: 'session-1',
      projectId: null,
      reason: 'expired'
    })
    expect(sender.send).toHaveBeenCalledTimes(1)

    expect(() =>
      handlers.get(IpcChannel.Approvals_RevokeGrant)?.(event, { grantId: '   ' })
    ).toThrow('Invalid approval grant revocation request')
  })

  function createSubagentRun(): SubagentRunRecord {
    return {
      runId: 'srun-1',
      sessionId: 'session-1',
      role: 'coder',
      task: 'Update auth',
      state: 'waiting_merge',
      contextMode: 'isolated',
      isolationMode: 'worktree',
      sandboxMode: 'workspace-write',
      approvalMode: 'ask',
      delegationDepth: 1,
      budget: {
        stepsUsed: 2,
        maxSteps: 10,
        toolCallsUsed: 3,
        maxToolCalls: 32,
        inputTokensUsed: 500,
        maxInputTokens: 64_000,
        elapsedMs: 1_200,
        timeoutMs: 180_000
      },
      usage: {
        inputTokens: 500,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 120,
        reasoningTokens: 0,
        totalTokens: 620,
        stepsWithUsage: 2
      },
      worktree: {
        state: 'ready_for_merge',
        worktreePath: '/tmp/wt-1',
        mergePolicy: 'manual'
      },
      createdAt: 1_000,
      updatedAt: 2_000
    }
  }

  it('user inspects and resumes a worker when a report contains credentials, then snapshots, responses and milestones show the same redaction', async () => {
    const { handlers, agents } = createHarness()
    const { event, sender } = createEvent({ id: 206 })
    const secret = 'https://api.example.com?api_key=Ab3dEf9gHi2jKl8m'
    const safe = 'https://api.example.com?api_key=[REDACTED_SECRET]'
    const run = { ...createSubagentRun(), summary: `Checked ${secret}`, error: `Failed ${secret}` }
    const display = { ...run, summary: `Checked ${safe}`, error: `Failed ${safe}` }
    const { sessionId, runId, role } = run
    const milestone = {
      id: 'evt-1',
      sessionId,
      runId,
      role,
      kind: 'failed' as const,
      message: run.error,
      timestamp: 2_000
    }
    agents.listSubagentRuns.mockResolvedValue([run])
    agents.getSubagentRunDetail.mockResolvedValue({ run, events: [milestone], hasHistory: true })
    agents.resumeSubagent.mockResolvedValue({
      runId,
      role,
      state: run.state,
      delivery: 'resumed',
      summary: run.summary,
      error: run.error,
      run
    })

    await expect(handlers.get(IpcChannel.Agents_ListRuns)?.(event, { sessionId })).resolves.toEqual(
      [display]
    )
    await expect(
      handlers.get(IpcChannel.Agents_GetRunDetail)?.(event, { sessionId, runId })
    ).resolves.toMatchObject({ run: display, events: [{ message: display.error }] })
    await expect(
      handlers.get(IpcChannel.Agents_Resume)?.(event, { sessionId, runId, message: 'Retry' })
    ).resolves.toMatchObject({ summary: display.summary, error: display.error, run: display })

    agents.emitSubagentEvent(sessionId, { type: 'run_snapshot', run })
    agents.emitSubagentEvent(sessionId, { type: 'event', event: milestone })
    expect(sender.send).toHaveBeenCalledWith(IpcChannel.Agents_Event, {
      type: 'subagent.upsert',
      sessionId,
      run: display
    })
    expect(sender.send).toHaveBeenCalledWith(IpcChannel.Agents_Event, {
      type: 'subagent.event',
      sessionId,
      event: { ...milestone, message: display.error }
    })
    expect(run.summary).toContain(secret)
    expect(milestone.message).toContain(secret)
  })

  it('user invokes agent lifecycle and worktree IPC channels when managing subagents, then requests validate and delegate cleanly', async () => {
    const { handlers, agents, event } = createHarness()
    const runRecord = createSubagentRun()
    const mergedRun: SubagentRunRecord = {
      ...runRecord,
      state: 'merged',
      worktree: { state: 'merged', worktreePath: '/tmp/wt-1', mergePolicy: 'manual' }
    }
    const discardedRun: SubagentRunRecord = {
      ...runRecord,
      state: 'discarded',
      worktree: { state: 'discarded', worktreePath: '/tmp/wt-1', mergePolicy: 'manual' }
    }

    agents.listSubagentRuns.mockResolvedValue([runRecord])
    agents.getSubagentRunDetail.mockResolvedValue({
      run: runRecord,
      events: [],
      hasHistory: true
    })
    agents.steerSubagent.mockResolvedValue({
      runId: 'srun-1',
      role: 'coder',
      delivery: 'steered',
      state: 'running'
    })
    agents.wrapUpSubagent.mockResolvedValue({
      runId: 'srun-1',
      mode: 'wrap_up',
      state: 'completed'
    })
    agents.abortSubagent.mockResolvedValue({
      runId: 'srun-1',
      mode: 'abort',
      state: 'aborted',
      worktreeDiscarded: true
    })
    agents.resumeSubagent.mockResolvedValue({
      runId: 'srun-1',
      role: 'coder',
      delivery: 'resumed',
      state: 'completed',
      run: runRecord
    })
    agents.inspectSubagentWorktreeDiff.mockResolvedValue({
      runId: 'srun-1',
      files: [
        { path: 'src/auth.ts', status: 'modified', insertions: 3, deletions: 1, binary: false }
      ],
      diffStat: { filesChanged: 1, insertions: 3, deletions: 1, paths: ['src/auth.ts'] },
      diffText: 'diff --git a/src/auth.ts b/src/auth.ts'
    })
    agents.mergeSubagentWorktree.mockResolvedValue({
      runId: 'srun-1',
      committed: true,
      rolledBack: false,
      stage: 'committed',
      appliedFiles: ['src/auth.ts'],
      run: mergedRun
    })
    agents.discardSubagentWorktree.mockResolvedValue({
      runId: 'srun-1',
      discarded: true,
      run: discardedRun
    })

    await expect(
      handlers.get(IpcChannel.Agents_ListRuns)?.(event, { sessionId: 'session-1' })
    ).resolves.toEqual([runRecord])
    await expect(
      handlers.get(IpcChannel.Agents_GetRunDetail)?.(event, {
        sessionId: 'session-1',
        runId: 'srun-1',
        eventLimit: 50
      })
    ).resolves.toEqual({ run: runRecord, events: [], hasHistory: true })
    await expect(
      handlers.get(IpcChannel.Agents_Steer)?.(event, {
        sessionId: 'session-1',
        runId: 'srun-1',
        message: 'Focus on tests'
      })
    ).resolves.toMatchObject({ delivery: 'steered', state: 'running' })
    await expect(
      handlers.get(IpcChannel.Agents_WrapUp)?.(event, {
        sessionId: 'session-1',
        runId: 'srun-1',
        reason: 'enough'
      })
    ).resolves.toMatchObject({ mode: 'wrap_up', state: 'completed' })
    await expect(
      handlers.get(IpcChannel.Agents_Abort)?.(event, {
        sessionId: 'session-1',
        runId: 'srun-1',
        discardWorktree: true
      })
    ).resolves.toMatchObject({ mode: 'abort', worktreeDiscarded: true })
    await expect(
      handlers.get(IpcChannel.Agents_Resume)?.(event, {
        sessionId: 'session-1',
        runId: 'srun-1',
        message: 'Continue',
        timeoutMs: 600_000
      })
    ).resolves.toMatchObject({ delivery: 'resumed', state: 'completed' })
    await expect(
      handlers.get(IpcChannel.Agents_WorktreeDiff)?.(event, {
        sessionId: 'session-1',
        runId: 'srun-1',
        filePath: 'src/auth.ts'
      })
    ).resolves.toMatchObject({
      runId: 'srun-1',
      files: [expect.objectContaining({ path: 'src/auth.ts' })]
    })
    await expect(
      handlers.get(IpcChannel.Agents_MergeWorktree)?.(event, {
        sessionId: 'session-1',
        runId: 'srun-1'
      })
    ).resolves.toMatchObject({ committed: true, appliedFiles: ['src/auth.ts'] })
    await expect(
      handlers.get(IpcChannel.Agents_DiscardWorktree)?.(event, {
        sessionId: 'session-1',
        runId: 'srun-1',
        reason: 'superseded'
      })
    ).resolves.toMatchObject({ discarded: true })

    expect(() =>
      handlers.get(IpcChannel.Agents_Steer)?.(event, {
        sessionId: 'session-1',
        runId: 'srun-1',
        message: '   '
      })
    ).toThrow('Invalid subagent steer request')
  })

  it('user starts a chat turn before opening agents tab when subagents stream events, then Agents_Event coalesces and detaches cleanly', async () => {
    vi.useFakeTimers()
    try {
      const { handlers, agents } = createHarness()
      const { event, sender, navigationListeners, destroyedListeners } = createEvent({ id: 205 })

      handlers.get(IpcChannel.Chat_StartTurn)?.(event, startTurnRequest)
      expect(agents.subscribeSubagentEvents).toHaveBeenCalledTimes(1)

      // Subsequent Agents_* invoke on the same sender reuses the existing subscription.
      await handlers.get(IpcChannel.Agents_ListRuns)?.(event, { sessionId: 'session-1' })
      expect(agents.subscribeSubagentEvents).toHaveBeenCalledTimes(1)

      agents.emitSubagentEvent('session-1', {
        type: 'output_delta',
        runId: 'srun-1',
        delta: 'Part 1 ',
        timestamp: 100
      })
      agents.emitSubagentEvent('session-1', {
        type: 'output_delta',
        runId: 'srun-1',
        delta: 'Part 2',
        timestamp: 105
      })
      expect(sender.send).not.toHaveBeenCalledWith(IpcChannel.Agents_Event, expect.anything())

      // Milestone event flushes buffered delta strictly before emitting subagent.event.
      agents.emitSubagentEvent('session-1', {
        type: 'event',
        event: {
          id: 'evt-1',
          runId: 'srun-1',
          sessionId: 'session-1',
          role: 'explorer',
          kind: 'progress',
          message: 'Step done',
          timestamp: 110
        }
      })

      const agentFrames = sender.send.mock.calls
        .filter(([channel]) => channel === IpcChannel.Agents_Event)
        .map(([, payload]) => payload)
      expect(agentFrames).toEqual([
        {
          type: 'subagent.delta',
          sessionId: 'session-1',
          subagentRunId: 'srun-1',
          stream: 'output',
          step: 0,
          delta: 'Part 1 Part 2',
          timestamp: 105
        },
        {
          type: 'subagent.event',
          sessionId: 'session-1',
          event: {
            id: 'evt-1',
            runId: 'srun-1',
            sessionId: 'session-1',
            role: 'explorer',
            kind: 'progress',
            message: 'Step done',
            timestamp: 110
          }
        }
      ])

      // Buffer another delta then navigate away: coalescer timer must be disposed without sending.
      agents.emitSubagentEvent('session-1', {
        type: 'output_delta',
        runId: 'srun-1',
        delta: 'Dropped on nav',
        timestamp: 120
      })
      for (const listener of navigationListeners) {
        listener({ isMainFrame: true, isSameDocument: false })
      }
      vi.advanceTimersByTime(50)
      expect(
        sender.send.mock.calls.filter(([channel]) => channel === IpcChannel.Agents_Event)
      ).toHaveLength(2)

      // Re-attaching after navigation works, and destroy cleans up permanently.
      await handlers.get(IpcChannel.Agents_ListRuns)?.(event, { sessionId: 'session-1' })
      expect(agents.subscribeSubagentEvents).toHaveBeenCalledTimes(2)
      for (const listener of destroyedListeners) listener()
      agents.emitSubagentEvent('session-1', {
        type: 'output_delta',
        runId: 'srun-1',
        delta: 'After destroy',
        timestamp: 200
      })
      vi.advanceTimersByTime(50)
      expect(
        sender.send.mock.calls.filter(([channel]) => channel === IpcChannel.Agents_Event)
      ).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user receives tool deltas when milestones contain secrets, then IPC forwards toolCallId and redacts secrets', async () => {
    vi.useFakeTimers()
    try {
      const { handlers, agents } = createHarness()
      const { event, sender } = createEvent({ id: 206 })

      await handlers.get(IpcChannel.Agents_ListRuns)?.(event, { sessionId: 'session-1' })

      agents.emitSubagentEvent('session-1', {
        type: 'output_delta',
        runId: 'srun-1',
        stream: 'stdout',
        toolCallId: 'tc-bash-1',
        delta: 'curl https://api.example.com?api_key=Ab3dEf9gHi2jKl8m\n',
        timestamp: 100
      })
      agents.emitSubagentEvent('session-1', {
        type: 'event',
        event: {
          id: 'evt-secret-1',
          runId: 'srun-1',
          sessionId: 'session-1',
          role: 'coder',
          kind: 'tool_call',
          toolCallId: 'tc-bash-1',
          toolName: 'Bash',
          message: 'Ran token=ghp_1234567890abcdef1234567890abcdef1234',
          payload: {
            phase: 'end',
            target: 'curl https://api.example.com?api_key=Ab3dEf9gHi2jKl8m',
            summary: 'api_key=Ab3dEf9gHi2jKl8m',
            errorLine: 'failed with ghp_1234567890abcdef1234567890abcdef1234',
            command: 'API_KEY=Ab3dEf9gHi2jKl8m pnpm test',
            input: {
              command: 'API_KEY=Ab3dEf9gHi2jKl8m pnpm test'
            }
          },
          timestamp: 110
        }
      })

      const frames = sender.send.mock.calls
        .filter(([channel]) => channel === IpcChannel.Agents_Event)
        .map(([, payload]) => payload)

      expect(frames).toHaveLength(2)
      expect(frames[0]).toMatchObject({
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'srun-1',
        toolCallId: 'tc-bash-1',
        stream: 'stdout',
        delta: expect.stringContaining('[REDACTED_SECRET]')
      })
      const serialized = JSON.stringify(frames)
      expect(serialized).not.toContain('Ab3dEf9gHi2jKl8m')
      expect(serialized).not.toContain('ghp_1234567890abcdef1234567890abcdef1234')
    } finally {
      vi.useRealTimers()
    }
  })

  it('user streams split secrets when subagents run, then flush redacts them', async () => {
    vi.useFakeTimers()
    try {
      const { handlers, agents, turnExecutor } = createHarness()
      const { event, sender } = createEvent({ id: 207 })

      turnExecutor.startTurn.mockImplementation((_input, emit) => {
        emit({
          type: 'chunk',
          requestId: startTurnRequest.requestId,
          chunk: { type: 'text-delta', id: 'main-t1', delta: 'Parent ' }
        })
        emit({
          type: 'subagent',
          requestId: startTurnRequest.requestId,
          event: {
            type: 'output_delta',
            runId: 'srun-dup',
            delta: 'duplicate-via-turn-stream',
            timestamp: 101
          }
        })
        emit({
          type: 'chunk',
          requestId: startTurnRequest.requestId,
          chunk: { type: 'text-delta', id: 'main-t1', delta: 'coalesced' }
        })
        emit({ type: 'finish', requestId: startTurnRequest.requestId })
      })

      await handlers.get(IpcChannel.Chat_StartTurn)?.(event, startTurnRequest)

      // Emit a secret split across two token deltas within the 16ms coalescer window.
      agents.emitSubagentEvent('session-1', {
        type: 'output_delta',
        runId: 'srun-split',
        stream: 'text',
        delta: 'token=ghp_1234567890abcdef',
        timestamp: 100
      })
      agents.emitSubagentEvent('session-1', {
        type: 'output_delta',
        runId: 'srun-split',
        stream: 'text',
        delta: '1234567890abcdef1234\n',
        timestamp: 104
      })
      vi.advanceTimersByTime(25)

      const turnFrames = sender.send.mock.calls
        .filter(([channel]) => channel === IpcChannel.Chat_TurnEvent)
        .map(([, payload]) => payload)
      // Duplicate `{ type: 'subagent' }` frame was suppressed on Chat_TurnEvent so Parent text coalesced cleanly!
      expect(turnFrames).toEqual([
        {
          type: 'chunk',
          requestId: startTurnRequest.requestId,
          chunk: { type: 'text-delta', id: 'main-t1', delta: 'Parent coalesced' }
        },
        { type: 'finish', requestId: startTurnRequest.requestId }
      ])

      const agentFrames = sender.send.mock.calls
        .filter(([channel]) => channel === IpcChannel.Agents_Event)
        .map(([, payload]) => payload)
      expect(agentFrames).toHaveLength(1)
      expect(JSON.stringify(agentFrames)).not.toContain('ghp_1234567890abcdef1234567890abcdef1234')
      expect(agentFrames[0]).toMatchObject({
        type: 'subagent.delta',
        subagentRunId: 'srun-split',
        delta: expect.stringContaining('[REDACTED_SECRET]')
      })
    } finally {
      vi.useRealTimers()
    }
  })
})
