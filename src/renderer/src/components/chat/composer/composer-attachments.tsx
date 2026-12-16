import { type ChatDocumentPart, CodeDocumentsMaxTextBytes } from '@mico/coding-agent/contracts'
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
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

const textEncoder = new TextEncoder()

function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes.toLocaleString('en-US')} B`
  const kilobytes = bytes / 1024
  const rounded = kilobytes >= 100 ? Math.round(kilobytes) : Number(kilobytes.toFixed(1))
  return `${rounded.toLocaleString('en-US')} KB`
}

function ComposerAttachmentList({
  disabled = false,
  documents,
  onDocumentsChange
}: ComposerAttachmentListProps): React.JSX.Element | null {
  const formattedSizes = React.useMemo(
    () =>
      documents.map((document) =>
        formatAttachmentBytes(textEncoder.encode(document.text).byteLength)
      ),
    [documents]
  )

  if (!documents.length) return null

  return (
    <AttachmentGroup aria-label="Attached documents">
      {documents.map((document, index) => (
        <Attachment key={`${document.name}-${index}`} size="sm" className="max-w-72">
          <AttachmentMedia>
            <FileTextIcon aria-hidden="true" />
          </AttachmentMedia>
          <AttachmentContent>
            <AttachmentTitle title={document.name}>{document.name}</AttachmentTitle>
            <AttachmentDescription>{formattedSizes[index]}</AttachmentDescription>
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
      ))}
    </AttachmentGroup>
  )
}

function ComposerAttachments({
  disabled = false,
  documents,
  onDocumentsChange,
  onErrorChange
}: ComposerAttachmentsProps): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const [tooltipOpen, setTooltipOpen] = React.useState(false)
  const [picking, setPicking] = React.useState(false)
  const documentsRef = React.useRef(documents)

  const handleOpenChange = React.useCallback((next: boolean): void => {
    setOpen(next)
    if (next) setTooltipOpen(false)
  }, [])

  React.useLayoutEffect(() => {
    documentsRef.current = documents
  }, [documents])

  const pickDocuments = async (): Promise<void> => {
    setPicking(true)
    try {
      const picked = await window.api.attachments.pickCodeDocuments()
      if (!picked.length) return

      const next = [...documentsRef.current, ...picked]
      const bytes = next.reduce(
        (total, document) => total + textEncoder.encode(document.text).byteLength,
        0
      )
      if (bytes > CodeDocumentsMaxTextBytes) {
        onErrorChange?.(
          'Cannot attach these files: the total exceeds 1 MiB. Remove an attachment or choose smaller files.'
        )
        return
      }
      onDocumentsChange(next)
      onErrorChange?.(null)
    } catch (cause) {
      onErrorChange?.(
        cause instanceof Error
          ? cause.message
          : 'Could not attach files. Try selecting the code or text files again.'
      )
    } finally {
      setPicking(false)
    }
  }

  return (
    <EnsureComposerTooltipProvider>
      <DropdownMenu open={open} onOpenChange={handleOpenChange}>
        <Tooltip open={tooltipOpen && !open} onOpenChange={(next) => setTooltipOpen(!open && next)}>
          <DropdownMenuTrigger asChild>
            <TooltipTrigger asChild>
              <Button
                aria-label={open ? 'Close attachment menu' : 'Add attachment'}
                className="rounded-lg border-0 bg-transparent text-text-secondary transition-colors duration-150 hover:bg-muted/75 hover:text-text-primary"
                disabled={disabled || picking}
                ink={false}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <PlusIcon
                  aria-hidden="true"
                  className={`transition-transform duration-[180ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none${open ? ' rotate-45' : ''}`}
                />
              </Button>
            </TooltipTrigger>
          </DropdownMenuTrigger>
          {open ? null : (
            <TooltipContent align="start" side="bottom">
              Add attachment
            </TooltipContent>
          )}
        </Tooltip>
        <DropdownMenuContent
          align="start"
          seed="composer-attachments"
          sideOffset={8}
          className="w-fit min-w-36 p-1.5 duration-[180ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none"
          side="top"
        >
          <DropdownMenuItem onSelect={() => void pickDocuments()}>
            <FileTextIcon aria-hidden="true" />
            Attach files
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </EnsureComposerTooltipProvider>
  )
}

export { ComposerAttachmentList, ComposerAttachments, formatAttachmentBytes }
