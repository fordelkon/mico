import { Button, Textarea } from '@mico/ui'
import { desktopApi } from '@renderer/api'
import type { ToolRecoveryRequest, ToolRecoveryState } from '@shared/ipc/schemas/tool-recovery'
import * as React from 'react'

type Outcome = Extract<ToolRecoveryRequest, { action: 'confirm' }>['outcome']
const choices: { value: Outcome; label: string }[] = [
  { value: 'completed', label: 'Completed' },
  { value: 'failed', label: 'Failed' },
  { value: 'not_executed', label: 'Did not run' }
]

function ToolRecovery({
  sessionId,
  onResolved
}: {
  sessionId: string
  onResolved: () => void
}): React.JSX.Element {
  const [tool, setTool] = React.useState<ToolRecoveryState['next']>(null)
  const outcomeGroup = React.useId()
  const [outcome, setOutcome] = React.useState<Outcome>()
  const [note, setNote] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [reviewed, setReviewed] = React.useState(false)
  const [error, setError] = React.useState<string>()

  const review = async (request: ToolRecoveryRequest): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      const { next } = await desktopApi.sessions.toolRecovery(request)
      setReviewed(!next)
      setTool(next)
      setOutcome(undefined)
      setNote('')
      if (!next && request.action === 'confirm') onResolved()
    } catch {
      setError(
        'Could not verify the saved tool outcome. Review the latest record before trying again.'
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-label="Tool recovery" className="my-3 space-y-2 text-sm text-text-secondary">
      {tool && !error ? (
        <>
          <p className="font-medium text-text-primary wrap-anywhere">
            {tool.toolName} · Step {tool.stepIndex} · {tool.remaining} unresolved
          </p>
          <p className="text-xs wrap-anywhere">
            {tool.startedAt !== null && <>{new Date(tool.startedAt).toLocaleString()} · </>}
            Call {tool.toolCallId}
          </p>
          {!!tool.argumentsPreview && (
            <>
              <p className="text-xs">Requested arguments{tool.truncated ? ' (truncated)' : ''}</p>
              <pre className="max-h-40 overflow-auto rounded-lg bg-code-body p-2 text-xs whitespace-pre-wrap wrap-anywhere">
                {tool.argumentsPreview}
              </pre>
            </>
          )}
          <fieldset className="flex flex-wrap gap-x-4 gap-y-1" disabled={busy}>
            <legend className="mb-2">
              Check the workspace or terminal first. Only record an outcome you verified.
            </legend>
            {choices.map(({ value, label }) => (
              <label key={value} className="flex items-center gap-1.5">
                <input
                  type="radio"
                  name={outcomeGroup}
                  checked={outcome === value}
                  onChange={() => setOutcome(value)}
                />
                {label}
              </label>
            ))}
          </fieldset>
          <Textarea
            aria-label="Verification notes"
            disabled={busy}
            maxLength={1000}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Describe what you verified. Leave out secrets."
            rows={2}
            value={note}
          />
          <p className="text-xs">
            This saves the outcome permanently. Retrying is a separate action and shares your notes
            with the model.
          </p>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              disabled={busy || !outcome || !note.trim()}
              onClick={() => {
                if (!outcome || !note.trim()) return
                void review({
                  sessionId,
                  action: 'confirm',
                  runId: tool.runId,
                  stepIndex: tool.stepIndex,
                  toolCallId: tool.toolCallId,
                  outcome,
                  note: note.trim()
                })
              }}
            >
              Confirm outcome
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setTool(null)}
            >
              Cancel
            </Button>
          </div>
        </>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void review({ action: 'review', sessionId })}
        >
          Review tool outcome
        </Button>
      )}
      {reviewed && !error && <p role="status">All recorded tool outcomes are resolved.</p>}
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
    </section>
  )
}

export { ToolRecovery }
