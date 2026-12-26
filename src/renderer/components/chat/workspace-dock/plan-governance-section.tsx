import { cn } from '@mico/ui/lib/utils'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import type {
  SessionPlanConstraint,
  SessionPlanFold,
  SessionPlanTaint
} from '@shared/ipc/schemas/plan-state'
import { FoldVerticalIcon, ShieldAlertIcon, ShieldCheckIcon } from 'lucide-react'
import type * as React from 'react'

type DiagnosticTone = 'destructive' | 'warning'

interface DiagnosticCheckItem {
  readonly key: string
  readonly label: string
  readonly tone: DiagnosticTone
}

function buildDiagnosticCheckItems(
  diagnostics: SessionDiagnostics | null | undefined
): readonly DiagnosticCheckItem[] {
  if (!diagnostics) return []
  const items: DiagnosticCheckItem[] = []
  const permissionDenials = diagnostics.recent.reduce((sum, run) => sum + run.permissionDenials, 0)
  const repeatedFailures = diagnostics.recent.reduce((sum, run) => sum + run.repeatedFailures, 0)

  if (diagnostics.failedRuns > 0) {
    items.push({
      key: 'failed-runs',
      label: `${diagnostics.failedRuns} failed ${diagnostics.failedRuns === 1 ? 'run' : 'runs'}`,
      tone: 'destructive'
    })
  }
  if (diagnostics.toolFailures > 0) {
    items.push({
      key: 'tool-failures',
      label: `${diagnostics.toolFailures} tool ${diagnostics.toolFailures === 1 ? 'failure' : 'failures'}`,
      tone: 'destructive'
    })
  }
  if (permissionDenials > 0) {
    items.push({
      key: 'permission-denials',
      label: `${permissionDenials} permission ${permissionDenials === 1 ? 'denial' : 'denials'}`,
      tone: 'warning'
    })
  }
  if (repeatedFailures > 0) {
    items.push({
      key: 'repeated-failures',
      label: `${repeatedFailures} repeated ${repeatedFailures === 1 ? 'failure' : 'failures'}`,
      tone: 'warning'
    })
  }
  if (diagnostics.cancelledRuns > 0) {
    items.push({
      key: 'cancelled-runs',
      label: `${diagnostics.cancelledRuns} stopped ${diagnostics.cancelledRuns === 1 ? 'run' : 'runs'}`,
      tone: 'warning'
    })
  }
  if (diagnostics.interruptedRuns > 0) {
    items.push({
      key: 'interrupted-runs',
      label: `${diagnostics.interruptedRuns} interrupted ${diagnostics.interruptedRuns === 1 ? 'run' : 'runs'}`,
      tone: 'destructive'
    })
  }

  return items
}

function GovernanceSection({
  diagnosticItems,
  taint,
  constraints,
  folds
}: {
  diagnosticItems: readonly DiagnosticCheckItem[]
  taint: SessionPlanTaint | null
  constraints: readonly SessionPlanConstraint[]
  folds: readonly SessionPlanFold[]
}): React.JSX.Element {
  const hasTaint = Boolean(taint && (taint.privateDataRead || taint.untrustedExternalIngested))
  const isElevatedTaint = Boolean(taint && taint.privateDataRead && taint.untrustedExternalIngested)

  return (
    <section aria-label="Session governance and checks" className="space-y-3">
      <h3 className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
        {isElevatedTaint ? (
          <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <ShieldCheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
        )}
        <span>Governance &amp; checks</span>
      </h3>

      {diagnosticItems.length > 0 && (
        <div className="space-y-1.5 rounded-lg bg-surface-well/45 px-3 py-2.5">
          <p className="text-[11px] font-medium text-text-secondary">Run checks</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] tabular-nums">
            {diagnosticItems.map((item) => (
              <span
                key={item.key}
                className={cn(
                  'font-medium',
                  item.tone === 'destructive' ? 'text-destructive' : 'text-warning'
                )}
              >
                {item.label}
              </span>
            ))}
          </div>
        </div>
      )}

      {hasTaint && taint && (
        <div className="space-y-1.5 rounded-lg bg-surface-well/45 px-3 py-2.5">
          <p className="text-[11px] font-medium text-text-secondary">Taint guard</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
            {taint.privateDataRead && (
              <span className="font-medium text-warning">Private data read</span>
            )}
            {taint.untrustedExternalIngested && (
              <span className="font-medium text-warning">Untrusted external input</span>
            )}
            {isElevatedTaint && (
              <span className="font-medium text-destructive">Elevated exfiltration guard</span>
            )}
          </div>
        </div>
      )}

      {constraints.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[11px] font-medium text-text-secondary">
            Quarantined constraints ({constraints.length})
          </p>
          <ul className="divide-y divide-border-hairline rounded-lg bg-surface-well/45 px-3 py-1">
            {constraints.map((constraint) => (
              <li key={constraint.id} className="space-y-1 py-2 first:pt-1 last:pb-1">
                <span className="font-mono text-[11px] text-text-tertiary">{constraint.kind}</span>
                <p className="whitespace-pre-wrap text-xs text-foreground wrap-anywhere">
                  {constraint.content}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {folds.length > 0 && (
        <div className="space-y-1.5">
          <p className="flex items-center gap-1.5 text-[11px] font-medium text-text-secondary">
            <FoldVerticalIcon aria-hidden="true" className="size-3 shrink-0 text-text-tertiary" />
            <span>Context folds ({folds.length})</span>
          </p>
          <ul className="divide-y divide-border-hairline rounded-lg bg-surface-well/45 px-3 py-1">
            {folds.map((fold) => (
              <li key={fold.id} className="space-y-1 py-2 first:pt-1 last:pb-1">
                <p className="text-xs text-foreground wrap-anywhere">{fold.summary}</p>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-text-tertiary tabular-nums">
                  <span className="font-mono">
                    #{fold.startSequence}–#{fold.endSequence}
                  </span>
                  <span>~{fold.estimatedSavedTokens.toLocaleString()} tok saved</span>
                  {fold.retainedHandlesCount > 0 && (
                    <span>
                      {fold.retainedHandlesCount} retained{' '}
                      {fold.retainedHandlesCount === 1 ? 'handle' : 'handles'}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

export { buildDiagnosticCheckItems, type DiagnosticCheckItem, GovernanceSection }
