import { Button } from '@mico/ui'
import { desktopApi } from '@renderer/api'
import type {
  MemoryItem,
  MemorySource,
  MemorySourceRequest,
  MemoryVersionView
} from '@shared/ipc/schemas/memory'
import * as React from 'react'

type SavedMemory = MemoryItem | MemoryVersionView
type SourceStatus = 'idle' | 'loading' | 'error' | 'unavailable'

function formatProvenance(sourceKind?: 'user' | 'assistant'): string {
  if (sourceKind === 'user') return 'Saved by you'
  if (sourceKind === 'assistant') return 'Saved by Mico'
  return 'Unknown source'
}

function formatTimestamp(timestamp: number | string): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return 'Unknown date'
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function OriginalMessage({
  request,
  hasQuote
}: {
  request: MemorySourceRequest
  hasQuote: boolean
}): React.JSX.Element {
  const [status, setStatus] = React.useState<SourceStatus>('idle')
  const [source, setSource] = React.useState<MemorySource>()
  const load = async (): Promise<void> => {
    setStatus('loading')
    try {
      const result = await desktopApi.memory.source(request)
      setSource(result ?? undefined)
      setStatus(result ? 'idle' : 'unavailable')
    } catch {
      setStatus('error')
    }
  }
  const loading = status === 'loading'
  return (
    <div className="space-y-2">
      <Button
        aria-expanded={Boolean(source)}
        disabled={loading}
        ink={false}
        onClick={() => (source ? setSource(undefined) : void load())}
        size="xs"
        type="button"
        variant="outline"
      >
        {source
          ? 'Hide original message'
          : loading
            ? 'Loading message…'
            : status === 'idle'
              ? 'View original message'
              : 'Retry source lookup'}
      </Button>
      {status === 'error' && (
        <p role="alert">Could not load the original message. Retry the lookup.</p>
      )}
      {status === 'unavailable' && (
        <p role="status">
          The original message is unavailable. Its chat may have been deleted or it may belong to a
          different workspace or branch.
        </p>
      )}
      {source && (
        <div className="space-y-1.5" role="status">
          <p className="wrap-anywhere">
            {source.sessionTitle} · Turn {source.turnOrdinal} · {formatTimestamp(source.recordedAt)}
          </p>
          <blockquote className="border-l-2 border-border-default pl-2.5 whitespace-pre-wrap text-text-primary wrap-anywhere">
            {source.excerpt}
          </blockquote>
          {source.truncated && <p>Showing an excerpt of the message.</p>}
          {hasQuote && (
            <p className={source.quoteMatched ? 'text-text-secondary' : 'text-warning'}>
              {source.quoteMatched
                ? 'The saved quote appears in this message.'
                : 'The saved quote was not found in this message. Review it before relying on this memory.'}
            </p>
          )}
        </div>
      )}
    </div>
  )
}

function MemoryEvidence({
  record,
  identity,
  projectId
}: {
  record: SavedMemory
  identity: Pick<MemoryItem, 'scope' | 'key'>
  projectId?: string
}): React.JSX.Element {
  const provenance = record.provenance
  const hasAnchor = Boolean(provenance?.sourceSessionId) && provenance?.sourceEventSeq !== undefined
  return (
    <section
      aria-label="Saved source"
      className="space-y-2 text-xs leading-relaxed text-text-secondary"
    >
      <p className="font-medium text-text-primary">
        Saved source · {formatProvenance(provenance?.sourceKind)}
      </p>
      {record.taintLevel === 'untrusted_context' && (
        <p className="text-warning">
          Saved with untrusted context. Review the source before relying on this memory.
        </p>
      )}
      {record.lastVerifiedAt && (
        <p>Last marked verified · {formatTimestamp(record.lastVerifiedAt)}</p>
      )}
      {record.sourceQuote && (
        <p className="whitespace-pre-wrap wrap-anywhere">Recorded quote · “{record.sourceQuote}”</p>
      )}
      {hasAnchor ? (
        <OriginalMessage
          key={record.revision}
          request={{
            projectId,
            scope: identity.scope,
            key: identity.key,
            revision: record.revision
          }}
          hasQuote={Boolean(record.sourceQuote)}
        />
      ) : provenance?.sourceSessionId ||
        provenance?.sourceKind === 'assistant' ||
        record.sourceQuote ? (
        <p className="wrap-anywhere">
          No original message is linked to this version.
          {provenance?.sourceSessionId && (
            <span className="block font-mono text-[11px]">
              Session {provenance.sourceSessionId}
            </span>
          )}
        </p>
      ) : null}
      {record.evidence?.length ? (
        <div className="space-y-1">
          <p className="font-medium">Linked files</p>
          {record.evidence.map((file, index) => {
            const reference = file.symbol ? `${file.filePath}#${file.symbol}` : file.filePath
            return (
              <div className="break-all" key={`${reference}:${index}`}>
                <span className="font-mono text-[11px] text-text-primary">{reference}</span>
                {file.gitBranch && <span> · Branch {file.gitBranch}</span>}
                {file.sha256 && (
                  <details>
                    <summary className="cursor-pointer text-text-tertiary">
                      Saved file fingerprint
                    </summary>
                    <code className="text-[11px]">SHA-256 {file.sha256}</code>
                  </details>
                )}
              </div>
            )
          })}
        </div>
      ) : null}
    </section>
  )
}

export { formatProvenance, formatTimestamp, MemoryEvidence }
