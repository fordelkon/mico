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
import { formatCompactBytes, utf8ByteLength } from '@renderer/utils/format-bytes'
import { FileTextIcon, PlusIcon, XIcon } from 'lucide-react'
import * as React from 'react'

import {
  EnsureComposerTooltipProvider,
  useMenuTooltipSuppression
} from './composer-tooltip-context'

type ComposerAttachmentListProps = {
  disabled?: boolean
  documents: ChatDocumentPart[]
  onDocumentsChange: (documents: ChatDocumentPart[]) => void
}

type ComposerAttachmentsProps = ComposerAttachmentListProps & {
  onErrorChange?: (error: string | null) => void
}

function ComposerAttachmentList({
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
  const {
    menuOpen: open,
    onMenuOpenChange: handleOpenChange,
    tooltipOpen,
    onTooltipOpenChange
  } = useMenuTooltipSuppression()
  const [picking, setPicking] = React.useState(false)
  const documentsRef = React.useRef(documents)

  React.useLayoutEffect(() => {
    documentsRef.current = documents
  }, [documents])

  const pickDocuments = async (): Promise<void> => {
    setPicking(true)
    try {
      const picked = await window.api.attachments.pickCodeDocuments()
      if (!picked.length) return

      const next = [...documentsRef.current, ...picked]
      const bytes = next.reduce((total, document) => total + utf8ByteLength(document.text), 0)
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
        <Tooltip open={tooltipOpen} onOpenChange={onTooltipOpenChange}>
          <DropdownMenuTrigger asChild>
            <TooltipTrigger asChild>
              <Button
                aria-label={open ? 'Close attachment menu' : 'Add attachment'}
                className="size-7 rounded-lg border-0 bg-transparent text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary"
                disabled={disabled || picking}
                ink={false}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <PlusIcon
                  aria-hidden="true"
                  className={`transition-transform duration-180 ease-ll-out motion-reduce:transition-none${open ? ' rotate-45' : ''}`}
                />
              </Button>
            </TooltipTrigger>
          </DropdownMenuTrigger>
          {open ? null : (
            <TooltipContent align="start" side="top">
              Add attachment
            </TooltipContent>
          )}
        </Tooltip>
        <DropdownMenuContent
          align="start"
          seed="composer-attachments"
          sideOffset={8}
          className="w-fit min-w-36 p-1.5 duration-180 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none"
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

export { ComposerAttachmentList, ComposerAttachments }
