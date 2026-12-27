import '@xterm/xterm/css/xterm.css'
import { Alert, Button, EnsureTooltipProvider } from '@mico/ui'
import { isMacPlatform } from '@renderer/api'
import { CircleAlertIcon, TerminalIcon } from 'lucide-react'
import * as React from 'react'
import {
  type TerminalConnectionState,
  TerminalExitedBanner,
  TerminalTabBar,
  TerminalViewportPane
} from './terminal-tab-bar'
import { readXtermTheme } from './terminal-theme'
import { useTerminalSessions } from './use-terminal-sessions'

interface TerminalTabProps {
  readonly projectId: string | null
  readonly active: boolean
  readonly onOpenExternalTerminal?: () => void
  readonly externalTerminalLabel?: string
  readonly onRunningCountChange?: (count: number) => void
}

const TerminalTab = React.memo(function TerminalTab({
  projectId,
  active,
  onOpenExternalTerminal,
  externalTerminalLabel,
  onRunningCountChange
}: TerminalTabProps): React.JSX.Element {
  const viewportHostRef = React.useRef<HTMLDivElement | null>(null)
  const {
    sessions,
    listStatus,
    activeSession,
    resolvedActiveSessionId,
    manualCreating,
    isAutoCreating,
    restartingSessionId,
    combinedError,
    handleMountRuntime,
    handleClearActiveSession,
    handleCreateSession,
    handleSelectSession,
    handleKillSession,
    handleRestartActiveSession,
    handleRetry
  } = useTerminalSessions({
    projectId,
    active,
    onRunningCountChange,
    viewportHostRef
  })

  const handleContainerKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (!active || !resolvedActiveSessionId || event.defaultPrevented) return
      const isMac = isMacPlatform()
      const isClearShortcut = isMac
        ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
        : event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey
      if (isClearShortcut && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        event.stopPropagation()
        handleClearActiveSession()
      }
    },
    [active, handleClearActiveSession, resolvedActiveSessionId]
  )

  if (!projectId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-8 text-center">
        <TerminalIcon aria-hidden="true" className="size-5 text-text-tertiary/55" />
        <p className="text-xs font-medium text-text-secondary">No workspace bound</p>
        <p className="max-w-56 text-[11px] leading-relaxed text-text-tertiary">
          Bind a workspace to open an in-app terminal.
        </p>
      </div>
    )
  }

  const connectionState: TerminalConnectionState | null =
    isAutoCreating || manualCreating
      ? 'connecting'
      : activeSession
        ? restartingSessionId === activeSession.id
          ? 'connecting'
          : activeSession.status
        : null
  const clearShortcutHint = isMacPlatform() ? '⌘K' : 'Ctrl+Shift+K'
  const externalButtonLabel = externalTerminalLabel
    ? `Open in ${externalTerminalLabel}`
    : 'Open external terminal'

  return (
    <EnsureTooltipProvider delayDuration={400} skipDelayDuration={200}>
      <div
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
        onKeyDown={handleContainerKeyDown}
      >
        <TerminalTabBar
          activeSession={activeSession}
          clearShortcutHint={clearShortcutHint}
          connectionState={connectionState}
          externalButtonLabel={externalButtonLabel}
          isCreateDisabled={manualCreating || isAutoCreating}
          resolvedActiveSessionId={resolvedActiveSessionId}
          restartingSessionId={restartingSessionId}
          sessions={sessions}
          onClearActiveSession={handleClearActiveSession}
          onCreateSession={() => void handleCreateSession()}
          onKillSession={(sessionId) => void handleKillSession(sessionId)}
          onOpenExternalTerminal={onOpenExternalTerminal}
          onRestartActiveSession={() => void handleRestartActiveSession()}
          onSelectSession={handleSelectSession}
        />

        {combinedError && (
          <div className="shrink-0 px-2.5 pt-2">
            <Alert
              className="flex items-center gap-2 rounded-lg py-1.5 pr-2 pl-2.5 text-xs"
              ink={false}
              seed="terminal-error"
              variant="destructive"
            >
              <CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <p className="min-w-0 flex-1 leading-snug">{combinedError}</p>
              <Button ink={false} size="xs" type="button" variant="outline" onClick={handleRetry}>
                Retry
              </Button>
            </Alert>
          </div>
        )}

        <div
          ref={viewportHostRef}
          className="workspace-terminal-canvas relative flex min-h-0 flex-1 flex-col overflow-hidden bg-code-body"
        >
          {sessions.length > 0 ? (
            <div className="min-h-0 flex-1 overflow-hidden px-3 py-2.5">
              {sessions.map((session) => (
                <TerminalViewportPane
                  key={session.id}
                  sessionId={session.id}
                  sessionName={session.name}
                  visible={session.id === resolvedActiveSessionId}
                  onMountRuntime={handleMountRuntime}
                />
              ))}
            </div>
          ) : listStatus === 'ready' && !isAutoCreating && !combinedError ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 py-8 text-center">
              <TerminalIcon aria-hidden="true" className="size-5 text-text-tertiary/55" />
              <p className="text-xs font-medium text-text-secondary">No active terminal</p>
              <Button
                ink={false}
                size="xs"
                type="button"
                variant="outline"
                onClick={() => void handleCreateSession()}
              >
                Create terminal
              </Button>
            </div>
          ) : null}
        </div>

        {activeSession && activeSession.status === 'exited' && (
          <TerminalExitedBanner
            isRestarting={restartingSessionId === activeSession.id}
            session={activeSession}
            onClose={() => void handleKillSession(activeSession.id)}
            onRestart={() => void handleRestartActiveSession()}
          />
        )}
      </div>
    </EnsureTooltipProvider>
  )
})

export type { TerminalTabProps }
export { readXtermTheme, TerminalTab }
