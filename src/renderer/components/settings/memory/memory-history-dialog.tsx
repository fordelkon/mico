import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Spinner
} from '@mico/ui'
import { desktopApi } from '@renderer/api'
import {
  MAX_MEMORY_HISTORY_LIMIT,
  type MemoryItem,
  type MemorySettings as MemoryPreferences,
  type MemoryVersionView
} from '@shared/ipc/schemas/memory'
import { RotateCcw } from 'lucide-react'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { SettingsAlert, SettingsRowsSkeleton } from '../settings-shell'
import { categoryLabels, DEFAULT_MEMORY_ERROR } from './memory-constants'
import { formatProvenance, formatTimestamp, MemoryEvidence } from './memory-evidence'
import { MemoryConditions } from './memory-record-card'

function MemoryHistoryDialog({
  item,
  projectId,
  onClose,
  onRolledBack
}: {
  item: MemoryItem
  projectId?: string
  onClose: () => void
  onRolledBack: (record: MemoryItem, settings: MemoryPreferences) => void
}): React.JSX.Element {
  const [versions, setVersions] = React.useState<MemoryVersionView[]>()
  const [currentRevision, setCurrentRevision] = React.useState(item.revision)
  const [rollingBackRev, setRollingBackRev] = React.useState<number | null>(null)
  const [comparing, setComparing] = React.useState<number>()
  const [error, setError] = React.useState<string>()
  const currentVersion = versions?.find((version) => version.revision === currentRevision)

  React.useEffect(() => {
    let active = true
    void desktopApi.memory
      .manage({
        action: 'history',
        projectId,
        scope: item.scope,
        key: item.key,
        limit: MAX_MEMORY_HISTORY_LIMIT
      })
      .then(
        (result) => {
          if (!active) return
          if (result.kind === 'history') {
            setVersions(result.versions)
            setCurrentRevision(result.currentRevision)
          }
        },
        (reason) => {
          if (active) setError(cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR))
        }
      )
    return () => {
      active = false
    }
  }, [item.key, item.scope, projectId])

  const rollback = async (targetRevision: number): Promise<void> => {
    setRollingBackRev(targetRevision)
    setError(undefined)
    try {
      const result = await desktopApi.memory.manage({
        action: 'rollback',
        projectId,
        scope: item.scope,
        key: item.key,
        expectedRevision: currentRevision,
        targetRevision
      })
      if (result.kind === 'rolled-back') {
        onRolledBack(result.record, result.settings)
        onClose()
      }
    } catch (reason) {
      setError(cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR))
    } finally {
      setRollingBackRev(null)
    }
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && rollingBackRev === null) onClose()
      }}
      open
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-xl">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            Version history for {item.key}
          </DialogTitle>
          <DialogDescription>
            Compare earlier versions before restoring. Restoring adds a new version.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="-mx-(--dialog-p) space-y-3 px-(--dialog-p) py-1">
          {error ? <SettingsAlert>{error}</SettingsAlert> : null}
          {!versions ? (
            error ? null : (
              <SettingsRowsSkeleton
                className="-mx-(--dialog-p)"
                label="Loading memory history"
                rows={3}
              />
            )
          ) : versions.length === 0 ? (
            <p className="py-8 text-center text-sm text-text-secondary">
              No version history found.
            </p>
          ) : (
            <div className="divide-y divide-border-hairline border-t border-border-hairline">
              {versions.length === MAX_MEMORY_HISTORY_LIMIT && (
                <p className="py-2 text-xs text-text-secondary">
                  Showing the latest {MAX_MEMORY_HISTORY_LIMIT} versions.
                </p>
              )}
              {versions.map((version) => {
                const isCurrent = version.revision === currentRevision
                const showComparison = version.revision === comparing && !!currentVersion
                return (
                  <div className="space-y-1.5 py-3.5 last:pb-0" key={version.revision}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-text-tertiary tabular-nums">
                        <span className="font-medium text-text-secondary">
                          Version {version.revision}
                          {isCurrent ? ' (current)' : ''}
                        </span>
                        <span>{formatTimestamp(version.recordedAt)}</span>
                        <span>{formatProvenance(version.provenance?.sourceKind)}</span>
                      </div>
                      {!isCurrent && currentVersion ? (
                        <Button
                          aria-expanded={showComparison}
                          aria-label={`Compare version ${version.revision}`}
                          disabled={rollingBackRev !== null}
                          ink={false}
                          onClick={() =>
                            setComparing(showComparison ? undefined : version.revision)
                          }
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          {showComparison ? 'Close comparison' : 'Compare'}
                        </Button>
                      ) : null}
                    </div>
                    {showComparison && currentVersion ? (
                      <section
                        aria-label={`Compare versions ${version.revision} and ${currentRevision}`}
                        className="space-y-3"
                      >
                        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                          {[version, currentVersion].map((entry) => (
                            <div className="min-w-0 space-y-2" key={entry.revision}>
                              <p className="text-xs font-medium text-text-secondary">
                                {entry === version ? 'Earlier' : 'Current'} · Version{' '}
                                {entry.revision}
                              </p>
                              <p className="text-sm font-medium text-text-primary wrap-anywhere">
                                {entry.summary}
                              </p>
                              <p className="whitespace-pre-wrap text-sm text-text-primary wrap-anywhere">
                                {entry.content}
                              </p>
                              <p className="text-xs text-text-secondary">
                                {categoryLabels[entry.category]} ·{' '}
                                {entry.verificationState ?? 'unverified'}
                                {entry.pinned ? ' · Pinned' : ''}
                              </p>
                              {entry.supersededAt !== null && (
                                <p className="text-xs text-text-tertiary">
                                  Replaced {formatTimestamp(entry.supersededAt)}
                                </p>
                              )}
                              <MemoryConditions record={entry} />
                              <MemoryEvidence
                                identity={item}
                                projectId={projectId}
                                record={entry}
                              />
                            </div>
                          ))}
                        </div>
                        <Button
                          disabled={rollingBackRev !== null}
                          ink={false}
                          onClick={() => void rollback(version.revision)}
                          size="sm"
                          type="button"
                          variant="outline"
                        >
                          {rollingBackRev === version.revision ? (
                            <Spinner />
                          ) : (
                            <RotateCcw className="size-3" />
                          )}
                          Restore version {version.revision}
                        </Button>
                      </section>
                    ) : (
                      <>
                        <p className="text-sm font-medium text-text-primary wrap-anywhere">
                          {version.summary}
                        </p>
                        <p className="line-clamp-3 whitespace-pre-wrap text-xs leading-relaxed text-text-secondary wrap-anywhere">
                          {version.content}
                        </p>
                      </>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </DialogBody>
        <DialogFooter className="mt-4">
          <Button
            disabled={rollingBackRev !== null}
            ink={false}
            onClick={onClose}
            size="sm"
            type="button"
            variant="ghost"
          >
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { MemoryHistoryDialog }
