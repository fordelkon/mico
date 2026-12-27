import { type ChatDocumentPart, CodeDocumentsMaxTextBytes } from '@mico/protocol'
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentGroup,
  AttachmentTitle,
  Button,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { desktopApi } from '@renderer/api'
import { formatCompactBytes, utf8ByteLength } from '@renderer/utils/format-bytes'
import { FileTextIcon, PlusIcon, XIcon } from 'lucide-react'
import * as React from 'react'

import { EnsureComposerTooltipProvider } from './composer-tooltip-context'

type ComposerAttachmentListProps = {
  disabled?: boolean
  documents: ChatDocumentPart[]
  onDocumentsChange: (documents: ChatDocumentPart[]) => void
}

type ComposerAttachmentsProps = ComposerAttachmentListProps & {
  onErrorChange?: (error: string | null) => void
}

const ComposerAttachmentList = React.memo(function ComposerAttachmentList({
  disabled = false,
  documents,
  onDocumentsChange
}: ComposerAttachmentListProps): React.JSX.Element | null {
  const formattedSizes = React.useMemo(
    () => documents.map((document) => formatCompactBytes(utf8ByteLength(document.text))),
    [documents]
  )

  if (!documents.length) return null

  return (
    <AttachmentGroup aria-label="Attached documents">
      {documents.map((document, index) => {
        const tooltipLabel = `${document.name} (${formattedSizes[index]})`
        return (
          <Attachment
            key={`${document.name}-${index}`}
            size="xs"
            className="max-w-72 min-w-0 flex-nowrap gap-1.5 border-0 bg-surface-well px-2 py-1"
            title={tooltipLabel}
          >
            <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-secondary" />
            <AttachmentContent className="flex items-baseline gap-1.5">
              <AttachmentTitle title={tooltipLabel}>{document.name}</AttachmentTitle>
              <span
                aria-hidden="true"
                className="shrink-0 text-[11px] tabular-nums text-text-tertiary"
              >
                {formattedSizes[index]}
              </span>
            </AttachmentContent>
            <AttachmentActions>
              <AttachmentAction
                aria-label={`Remove ${document.name}`}
                disabled={disabled}
                ink={false}
                onClick={() =>
                  onDocumentsChange(documents.filter((candidate) => candidate !== document))
                }
                type="button"
              >
                <XIcon aria-hidden="true" />
              </AttachmentAction>
            </AttachmentActions>
          </Attachment>
        )
      })}
    </AttachmentGroup>
  )
})

const ComposerAttachments = React.memo(function ComposerAttachments({
  disabled = false,
  documents,
  onDocumentsChange,
  onErrorChange
}: ComposerAttachmentsProps): React.JSX.Element {
  const [picking, setPicking] = React.useState(false)
  const documentsRef = React.useRef(documents)

  React.useLayoutEffect(() => {
    documentsRef.current = documents
  }, [documents])

  const pickDocuments = async (): Promise<void> => {
    setPicking(true)
    try {
      const picked = await desktopApi.attachments.pickCodeDocuments()
      if (!picked.length) return

      const next = [...documentsRef.current, ...picked]
      const bytes = next.reduce((total, document) => total + utf8ByteLength(document.text), 0)
      if (bytes > CodeDocumentsMaxTextBytes) {
        onErrorChange?.('Attachments exceed the 1 MB limit.')
        return
      }
      onDocumentsChange(next)
      onErrorChange?.(null)
    } catch (cause) {
      onErrorChange?.(cause instanceof Error ? cause.message : 'Could not attach files. Try again.')
    } finally {
      setPicking(false)
    }
  }

  return (
    <EnsureComposerTooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label="Add attachment"
            className="size-7 rounded-lg border-0 bg-transparent text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            disabled={disabled || picking}
            ink={false}
            onClick={() => void pickDocuments()}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <PlusIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent align="start" side="top" sideOffset={6}>
          Add attachment
        </TooltipContent>
      </Tooltip>
    </EnsureComposerTooltipProvider>
  )
})

export { ComposerAttachmentList, ComposerAttachments }
