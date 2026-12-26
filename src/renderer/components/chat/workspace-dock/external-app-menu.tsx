import {
  Button,
  EnsureTooltipProvider,
  onOverlayCloseAutoFocus,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { getDesktopApi } from '@renderer/api'
import type {
  ExternalAppCategory,
  ExternalAppDescriptor,
  ExternalAppId,
  WorkspaceExternalApps
} from '@shared/ipc/schemas/external-apps'
import {
  CheckIcon,
  Code2Icon,
  CopyIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  TerminalIcon
} from 'lucide-react'
import * as React from 'react'
import { useMenuTooltipSuppression } from '../composer/composer-tooltip-context'

const PREFERRED_TERMINAL_STORAGE_KEY = 'mico.externalApp.terminal'
const PREFERRED_EDITOR_STORAGE_KEY = 'mico.externalApp.editor'

const EMPTY_EXTERNAL_APPS: readonly ExternalAppDescriptor[] = []

const FALLBACK_FILE_MANAGER: ExternalAppDescriptor = {
  id: 'file-manager',
  name: 'Finder',
  category: 'file-manager'
}

const EXTERNAL_APP_CATEGORY_BY_ID = {
  terminal: 'terminal',
  iterm: 'terminal',
  ghostty: 'terminal',
  warp: 'terminal',
  wezterm: 'terminal',
  kitty: 'terminal',
  'windows-terminal': 'terminal',
  powershell: 'terminal',
  cursor: 'editor',
  vscode: 'editor',
  'vscode-insiders': 'editor',
  zed: 'editor',
  windsurf: 'editor',
  'file-manager': 'file-manager'
} as const satisfies Record<ExternalAppId, ExternalAppCategory>

interface WorkspaceExternalAppsController {
  readonly apps: readonly ExternalAppDescriptor[]
  readonly terminals: readonly ExternalAppDescriptor[]
  readonly editors: readonly ExternalAppDescriptor[]
  readonly fileManager: ExternalAppDescriptor
  readonly preferredTerminal: ExternalAppDescriptor | null
  readonly preferredEditor: ExternalAppDescriptor | null
  readonly openInApp: (
    projectId: string,
    appId: ExternalAppId,
    relativePath?: string
  ) => Promise<void>
}

interface WorkspaceExternalControlsProps {
  readonly projectId: string
  readonly projectRootPath?: string | null
  readonly externalApps: WorkspaceExternalAppsController
}

interface CopyPathFeedback {
  readonly path: string
  readonly active: boolean
}

const IDLE_COPY_FEEDBACK: CopyPathFeedback = { path: '', active: false }

const MENU_ROW_CLASS =
  'flex h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 motion-reduce:transition-none'

function readStoredAppId(storageKey: string): string | null {
  try {
    return window.localStorage.getItem(storageKey)
  } catch {
    return null
  }
}

function writeStoredAppId(storageKey: string, appId: ExternalAppId): void {
  try {
    window.localStorage.setItem(storageKey, appId)
  } catch {
    // Ignore storage failures in restricted or read-only browser contexts.
  }
}

function useWorkspaceExternalApps(): WorkspaceExternalAppsController {
  const [apps, setApps] = React.useState<readonly ExternalAppDescriptor[]>(EMPTY_EXTERNAL_APPS)
  const [preferredTerminalId, setPreferredTerminalId] = React.useState<string | null>(() =>
    readStoredAppId(PREFERRED_TERMINAL_STORAGE_KEY)
  )
  const [preferredEditorId, setPreferredEditorId] = React.useState<string | null>(() =>
    readStoredAppId(PREFERRED_EDITOR_STORAGE_KEY)
  )
  const inFlightRef = React.useRef<Promise<WorkspaceExternalApps> | null>(null)

  React.useEffect(() => {
    const listExternalAppsApi = getDesktopApi()?.workspaces?.listExternalApps
    if (!listExternalAppsApi) return

    let cancelled = false
    let requestPromise = inFlightRef.current
    if (!requestPromise) {
      requestPromise = listExternalAppsApi()
      inFlightRef.current = requestPromise
      const clearInFlight = (): void => {
        if (inFlightRef.current === requestPromise) {
          inFlightRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    void requestPromise.then(
      (result) => {
        if (cancelled) return
        setApps(result.apps)
      },
      () => {
        if (cancelled) return
        setApps(EMPTY_EXTERNAL_APPS)
      }
    )

    return () => {
      cancelled = true
    }
  }, [])

  const terminals = React.useMemo(() => apps.filter((app) => app.category === 'terminal'), [apps])
  const editors = React.useMemo(() => apps.filter((app) => app.category === 'editor'), [apps])
  const fileManager = React.useMemo(
    () => apps.find((app) => app.category === 'file-manager') ?? FALLBACK_FILE_MANAGER,
    [apps]
  )

  const preferredTerminal = React.useMemo(
    () =>
      (preferredTerminalId ? terminals.find((app) => app.id === preferredTerminalId) : undefined) ??
      terminals[0] ??
      null,
    [preferredTerminalId, terminals]
  )
  const preferredEditor = React.useMemo(
    () =>
      (preferredEditorId ? editors.find((app) => app.id === preferredEditorId) : undefined) ??
      editors[0] ??
      null,
    [editors, preferredEditorId]
  )

  const openInApp = React.useCallback(
    async (projectId: string, appId: ExternalAppId, relativePath?: string): Promise<void> => {
      const category = EXTERNAL_APP_CATEGORY_BY_ID[appId]
      if (category === 'terminal') {
        setPreferredTerminalId(appId)
        writeStoredAppId(PREFERRED_TERMINAL_STORAGE_KEY, appId)
      } else if (category === 'editor') {
        setPreferredEditorId(appId)
        writeStoredAppId(PREFERRED_EDITOR_STORAGE_KEY, appId)
      }

      const openExternalApi = getDesktopApi()?.workspaces?.openExternal
      if (openExternalApi) {
        try {
          await openExternalApi(
            relativePath ? { projectId, appId, relativePath } : { projectId, appId }
          )
        } catch {
          // Keep workspace header actions calm if the external app cannot launch.
        }
        return
      }

      if (appId === 'file-manager') {
        const revealApi = getDesktopApi()?.workspaces?.reveal
        if (revealApi) {
          try {
            await revealApi(projectId)
          } catch {
            // Keep workspace header actions calm if revealing the folder fails.
          }
        }
      }
    },
    []
  )

  return React.useMemo(
    () => ({
      apps,
      terminals,
      editors,
      fileManager,
      preferredTerminal,
      preferredEditor,
      openInApp
    }),
    [apps, editors, fileManager, openInApp, preferredEditor, preferredTerminal, terminals]
  )
}

function WorkspaceExternalControls({
  projectId,
  projectRootPath,
  externalApps
}: WorkspaceExternalControlsProps): React.JSX.Element {
  const { menuOpen, onMenuOpenChange, tooltipOpen, onTooltipOpenChange } =
    useMenuTooltipSuppression()
  const [copyFeedback, setCopyFeedback] = React.useState<CopyPathFeedback>(IDLE_COPY_FEEDBACK)
  const isMountedRef = React.useRef(true)
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const handleMenuOpenChange = React.useCallback(
    (nextOpen: boolean): void => {
      onMenuOpenChange(nextOpen)
      if (!nextOpen) {
        setCopyFeedback(IDLE_COPY_FEEDBACK)
      }
    },
    [onMenuOpenChange]
  )

  const handleCopyPath = React.useCallback((): void => {
    if (!projectRootPath) return
    const clipboard = navigator.clipboard
    if (!clipboard?.writeText) return
    const copiedPath = projectRootPath
    void clipboard.writeText(copiedPath).then(
      () => {
        if (!isMountedRef.current) return
        setCopyFeedback({ path: copiedPath, active: true })
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => {
          if (isMountedRef.current) setCopyFeedback(IDLE_COPY_FEEDBACK)
        }, 1_600)
      },
      () => {
        if (isMountedRef.current) setCopyFeedback(IDLE_COPY_FEEDBACK)
      }
    )
  }, [projectRootPath])

  const { editors, fileManager, openInApp, preferredEditor, preferredTerminal, terminals } =
    externalApps
  const isPathCopied = Boolean(
    projectRootPath && copyFeedback.active && copyFeedback.path === projectRootPath
  )

  return (
    <EnsureTooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
      <Tooltip disableHoverableContent open={tooltipOpen} onOpenChange={onTooltipOpenChange}>
        <Popover open={menuOpen} onOpenChange={handleMenuOpenChange}>
          <PopoverTrigger asChild>
            <TooltipTrigger asChild>
              <Button
                aria-label="Open workspace externally"
                className="size-7 shrink-0 rounded-[7px] text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary motion-reduce:transition-none"
                ink={false}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <ExternalLinkIcon aria-hidden="true" className="size-3.5 shrink-0" />
              </Button>
            </TooltipTrigger>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="w-56 gap-1 rounded-xl p-1.5 text-xs"
            seed="workspace-external-apps"
            side="bottom"
            onCloseAutoFocus={onOverlayCloseAutoFocus()}
          >
            <div
              aria-label="Open workspace externally"
              className="flex flex-col gap-0.5"
              role="group"
            >
              {editors.length > 0 && (
                <div className="flex flex-col gap-0.5">
                  <p className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-text-tertiary">
                    Editors
                  </p>
                  {editors.map((app) => {
                    const isPreferred = preferredEditor?.id === app.id
                    return (
                      <button
                        key={app.id}
                        aria-current={isPreferred ? 'true' : undefined}
                        className={MENU_ROW_CLASS}
                        type="button"
                        onClick={() => {
                          handleMenuOpenChange(false)
                          void openInApp(projectId, app.id)
                        }}
                      >
                        <Code2Icon
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-text-tertiary"
                        />
                        <span className="min-w-0 flex-1 truncate text-text-primary">
                          {app.name}
                        </span>
                        {isPreferred && (
                          <CheckIcon
                            aria-hidden="true"
                            className="size-3 shrink-0 text-text-secondary"
                          />
                        )}
                      </button>
                    )
                  })}
                </div>
              )}

              {editors.length > 0 && terminals.length > 0 && (
                <div aria-hidden="true" className="my-1 h-px bg-border-hairline" />
              )}

              {terminals.length > 0 && (
                <div className="flex flex-col gap-0.5">
                  <p className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-text-tertiary">
                    Terminals
                  </p>
                  {terminals.map((app) => {
                    const isPreferred = preferredTerminal?.id === app.id
                    return (
                      <button
                        key={app.id}
                        aria-current={isPreferred ? 'true' : undefined}
                        className={MENU_ROW_CLASS}
                        type="button"
                        onClick={() => {
                          handleMenuOpenChange(false)
                          void openInApp(projectId, app.id)
                        }}
                      >
                        <TerminalIcon
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-text-tertiary"
                        />
                        <span className="min-w-0 flex-1 truncate text-text-primary">
                          {app.name}
                        </span>
                        {isPreferred && (
                          <CheckIcon
                            aria-hidden="true"
                            className="size-3 shrink-0 text-text-secondary"
                          />
                        )}
                      </button>
                    )
                  })}
                </div>
              )}

              {(editors.length > 0 || terminals.length > 0) && (
                <div aria-hidden="true" className="my-1 h-px bg-border-hairline" />
              )}

              <div className="flex flex-col gap-0.5">
                <p className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-text-tertiary">
                  Workspace
                </p>
                <button
                  className={MENU_ROW_CLASS}
                  type="button"
                  onClick={() => {
                    handleMenuOpenChange(false)
                    void openInApp(projectId, fileManager.id)
                  }}
                >
                  <FolderOpenIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-text-tertiary"
                  />
                  <span className="min-w-0 flex-1 truncate text-text-primary">
                    Reveal in {fileManager.name}
                  </span>
                </button>

                {projectRootPath && (
                  <button className={MENU_ROW_CLASS} type="button" onClick={handleCopyPath}>
                    {isPathCopied ? (
                      <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
                    ) : (
                      <CopyIcon
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-text-tertiary"
                      />
                    )}
                    <span className="min-w-0 flex-1 truncate text-text-primary">
                      {isPathCopied ? 'Copied workspace path' : 'Copy workspace path'}
                    </span>
                  </button>
                )}
              </div>
            </div>
          </PopoverContent>
        </Popover>
        {menuOpen ? null : (
          <TooltipContent side="bottom" sideOffset={6}>
            Open workspace externally
          </TooltipContent>
        )}
      </Tooltip>
    </EnsureTooltipProvider>
  )
}

export type { WorkspaceExternalAppsController, WorkspaceExternalControlsProps }
export {
  PREFERRED_EDITOR_STORAGE_KEY,
  PREFERRED_TERMINAL_STORAGE_KEY,
  useWorkspaceExternalApps,
  WorkspaceExternalControls
}
