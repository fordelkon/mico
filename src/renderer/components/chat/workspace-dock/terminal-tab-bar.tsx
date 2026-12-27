import { Button, IconTooltipButton } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type { TerminalSessionSummary } from '@shared/ipc/schemas/terminal'
import { EraserIcon, ExternalLinkIcon, PlusIcon, RefreshCwIcon, XIcon } from 'lucide-react'
import * as React from 'react'

type TerminalConnectionState = 'connected' | 'connecting' | 'exited'

interface ConnectionStatusMeta {
  readonly label: string
  readonly dotClass: string
}

const CONNECTION_STATUS_META = {
  connected: { label: 'Connected', dotClass: 'bg-success' },
  connecting: { label: 'Connecting...', dotClass: 'bg-warning' },
  exited: { label: 'Exited', dotClass: 'bg-destructive' }
} as const satisfies Record<TerminalConnectionState, ConnectionStatusMeta>

interface TerminalViewportPaneProps {
  readonly sessionId: string
  readonly sessionName: string
  readonly visible: boolean
  readonly onMountRuntime: (sessionId: string, container: HTMLDivElement) => () => void
}

const TerminalViewportPane = React.memo(function TerminalViewportPane({
  sessionId,
  sessionName,
  visible,
  onMountRuntime
}: TerminalViewportPaneProps): React.JSX.Element {
  const containerRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    const container = containerRef.current
    if (!container) return
    return onMountRuntime(sessionId, container)
  }, [onMountRuntime, sessionId])

  return (
    <div
      ref={containerRef}
      aria-label={`${sessionName} output`}
      className={visible ? 'workspace-terminal-pane h-full w-full overflow-hidden' : 'hidden'}
      role="region"
    />
  )
})

interface TerminalTabBarProps {
  readonly sessions: readonly TerminalSessionSummary[]
  readonly activeSession: TerminalSessionSummary | null
  readonly resolvedActiveSessionId: string | null
  readonly connectionState: TerminalConnectionState | null
  readonly isCreateDisabled: boolean
  readonly restartingSessionId: string | null
  readonly clearShortcutHint: string
  readonly externalButtonLabel: string
  readonly onSelectSession: (sessionId: string) => void
  readonly onKillSession: (sessionId: string) => void
  readonly onCreateSession: () => void
  readonly onClearActiveSession: () => void
  readonly onRestartActiveSession: () => void
  readonly onOpenExternalTerminal?: () => void
}

function TerminalTabBar({
  sessions,
  activeSession,
  resolvedActiveSessionId,
  connectionState,
  isCreateDisabled,
  restartingSessionId,
  clearShortcutHint,
  externalButtonLabel,
  onSelectSession,
  onKillSession,
  onCreateSession,
  onClearActiveSession,
  onRestartActiveSession,
  onOpenExternalTerminal
}: TerminalTabBarProps): React.JSX.Element {
  const statusMeta = connectionState ? CONNECTION_STATUS_META[connectionState] : null

  return (
    <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-2">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {sessions.map((session) => {
          const isSelected = session.id === resolvedActiveSessionId
          return (
            <div
              key={session.id}
              className={cn(
                'group/term-tab inline-flex h-6 max-w-32 shrink-0 items-center rounded-md text-[11px] transition-colors duration-150 motion-reduce:transition-none',
                isSelected
                  ? 'bg-surface-active font-medium text-text-primary'
                  : 'text-text-tertiary hover:bg-surface-hover hover:text-text-primary'
              )}
            >
              <button
                aria-current={isSelected ? 'true' : undefined}
                className="inline-flex h-full min-w-0 cursor-pointer items-center truncate rounded-l-md pr-1 pl-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                type="button"
                onClick={() => onSelectSession(session.id)}
              >
                <span className="truncate">{session.name}</span>
              </button>
              <button
                aria-label={`Close ${session.name}`}
                className={cn(
                  'mr-1 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-xs text-text-tertiary transition-opacity duration-150 hover:bg-surface-hover hover:text-text-primary focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none',
                  isSelected
                    ? 'opacity-80 hover:opacity-100'
                    : '[@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover/term-tab:opacity-100 group-focus-within/term-tab:opacity-100 focus-visible:opacity-100'
                )}
                type="button"
                onClick={() => onKillSession(session.id)}
              >
                <XIcon aria-hidden="true" className="size-2.5" />
              </button>
            </div>
          )
        })}

        <IconTooltipButton
          className="size-6 shrink-0 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          disabled={isCreateDisabled}
          icon={<PlusIcon aria-hidden="true" className="size-3" />}
          ink={false}
          label="New terminal"
          size="icon-xs"
          tooltip="New terminal"
          tooltipSide="bottom"
          type="button"
          onClick={onCreateSession}
        />
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {statusMeta && (
          <span
            className="inline-flex items-center gap-1.5 text-[11px] text-text-tertiary"
            role="status"
          >
            <span
              aria-hidden="true"
              className={cn('size-1.5 shrink-0 rounded-full', statusMeta.dotClass)}
            />
            <span>{statusMeta.label}</span>
          </span>
        )}

        {activeSession && (
          <IconTooltipButton
            className="size-6 shrink-0 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            icon={<EraserIcon aria-hidden="true" className="size-3" />}
            ink={false}
            label="Clear terminal"
            size="icon-xs"
            tooltip={`Clear terminal (${clearShortcutHint})`}
            tooltipSide="bottom"
            type="button"
            onClick={onClearActiveSession}
          />
        )}

        {activeSession && (
          <IconTooltipButton
            className="size-6 shrink-0 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            disabled={restartingSessionId === activeSession.id}
            icon={
              <RefreshCwIcon
                aria-hidden="true"
                className={cn(
                  'size-3',
                  restartingSessionId === activeSession.id &&
                    'animate-spin motion-reduce:animate-none'
                )}
              />
            }
            ink={false}
            label="Restart terminal"
            size="icon-xs"
            tooltip="Restart terminal"
            tooltipSide="bottom"
            type="button"
            onClick={onRestartActiveSession}
          />
        )}

        {onOpenExternalTerminal && (
          <IconTooltipButton
            className="size-6 shrink-0 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            icon={<ExternalLinkIcon aria-hidden="true" className="size-3" />}
            ink={false}
            label={externalButtonLabel}
            size="icon-xs"
            tooltip={externalButtonLabel}
            tooltipSide="bottom"
            type="button"
            onClick={onOpenExternalTerminal}
          />
        )}
      </div>
    </div>
  )
}

interface TerminalExitedBannerProps {
  readonly session: TerminalSessionSummary
  readonly isRestarting: boolean
  readonly onRestart: () => void
  readonly onClose: () => void
}

function TerminalExitedBanner({
  session,
  isRestarting,
  onRestart,
  onClose
}: TerminalExitedBannerProps): React.JSX.Element {
  return (
    <div
      aria-label="Exited terminal actions"
      className="flex shrink-0 items-center justify-between gap-2 border-t border-border-hairline bg-surface-well/65 px-3 py-1.5 text-xs"
      role="region"
    >
      <span className="min-w-0 truncate text-[11px] text-text-secondary tabular-nums">
        {session.exitCode !== null ? `Process exited (code ${session.exitCode})` : 'Process exited'}
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          disabled={isRestarting}
          ink={false}
          size="xs"
          type="button"
          variant="outline"
          onClick={onRestart}
        >
          Restart
        </Button>
        <Button ink={false} size="xs" type="button" variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
    </div>
  )
}

export { type TerminalConnectionState, TerminalExitedBanner, TerminalTabBar, TerminalViewportPane }
