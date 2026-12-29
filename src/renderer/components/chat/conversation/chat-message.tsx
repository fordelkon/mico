import {
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  Bubble,
  BubbleContent,
  Button,
  IconSwap,
  IconTooltipButton,
  Message,
  MessageContent,
  MessageFooter,
  MessageHeader
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type { MicoUIMessage } from '@renderer/types/chat'
import { ArrowUpRightIcon, CheckIcon, CircleMinusIcon, CopyIcon, FileTextIcon } from 'lucide-react'
import * as React from 'react'
import { Markdown } from '../../markdown/markdown'
import { useReadingPreference } from '../../settings/appearances/reading-preferences'
import { SpeechButton } from '../../settings/chat/speech'
import { AgentActivityTimeline, AgentLoadingIndicator } from './agent-activity'
import {
  type AssistantBlock,
  createAssistantPartsCache,
  type DocumentAttachment,
  EMPTY_ASSISTANT_BLOCKS,
  formatDocumentAttachment,
  groupAssistantParts
} from './chat-message-parts'
import { SteeringReceiptRow } from './steering-receipts'

const EMPTY_DOCUMENTS: readonly DocumentAttachment[] = Object.freeze([])

const MessageText = React.memo(function MessageText({
  text,
  isStreaming,
  constrainMeasure = true
}: {
  text: string
  isStreaming: boolean
  constrainMeasure?: boolean
}): React.JSX.Element {
  const markdown = useReadingPreference('markdown')
  return markdown ? (
    <Markdown text={text} isStreaming={isStreaming} />
  ) : (
    <div
      className={cn(
        'mico-plaintext whitespace-pre-wrap wrap-break-word [text-autospace:normal] [line-break:strict]',
        constrainMeasure ? 'max-w-[min(100%,var(--chat-prose-measure,66ch))]' : 'max-w-full'
      )}
      data-streaming={isStreaming ? 'true' : 'false'}
    >
      {text}
    </div>
  )
})

type ChatMessageProps = {
  message: MicoUIMessage
  label?: React.ReactNode
  sessionId?: string
  isStreaming: boolean
  feedback?: React.ReactNode
  onInspectContext?: () => void
  onOpenAgent?: (runId: string) => void
  pendingLabel?: string
  showActions?: boolean
}

// Keep long pasted logs from pushing the response out of view. Render a plain
// excerpt so a partial code fence or link never becomes interactive Markdown.
function UserMessageText({ text }: { text: string }): React.JSX.Element {
  const [expanded, setExpanded] = React.useState(false)
  const contentId = React.useId()
  const long = text.length > 1200 || text.split('\n', 13).length > 12
  const lineCount = React.useMemo(
    () => (long ? (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n').length : 0),
    [long, text]
  )
  return (
    <>
      <div id={contentId} data-testid="answer-content">
        {long && !expanded ? (
          <div className="line-clamp-6 whitespace-pre-wrap wrap-anywhere [mask-image:linear-gradient(to_bottom,#000_68%,transparent_100%)]">
            {text.slice(0, 1200)}
          </div>
        ) : (
          <MessageText constrainMeasure={false} isStreaming={false} text={text} />
        )}
      </div>
      {long && (
        <div className="mt-1.5 flex items-center gap-2">
          <Button
            aria-controls={contentId}
            aria-expanded={expanded}
            className="-ml-1.5 h-7 px-1.5 text-xs font-medium text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            ink={false}
            onClick={() => setExpanded(!expanded)}
            size="sm"
            type="button"
            variant="ghost"
          >
            {expanded ? 'Show less' : 'Show full message'}
          </Button>
          {!expanded && lineCount > 1 ? (
            <span className="text-[length:var(--type-micro)] tabular-nums text-text-tertiary">
              {lineCount} lines
            </span>
          ) : null}
        </div>
      )}
    </>
  )
}

function ChatMessageComponent({
  message,
  label,
  sessionId,
  isStreaming,
  feedback,
  onInspectContext,
  onOpenAgent,
  pendingLabel,
  showActions = false
}: ChatMessageProps): React.JSX.Element {
  const [copyState, setCopyState] = React.useState<'idle' | 'copying' | 'copied' | 'failed'>('idle')
  const [partsCache] = React.useState(createAssistantPartsCache)
  const isUser = message.role === 'user'
  const assistantBlocks = React.useMemo(
    () => (isUser ? EMPTY_ASSISTANT_BLOCKS : groupAssistantParts(message.parts, partsCache)),
    [isUser, message.parts, partsCache]
  )
  const text = React.useMemo(() => {
    if (!isUser && isStreaming) return ''
    return isUser
      ? message.parts
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('')
      : assistantBlocks
          .filter(
            (block): block is Extract<AssistantBlock, { type: 'text' }> => block.type === 'text'
          )
          .map((block) => block.text)
          .join('\n\n')
  }, [assistantBlocks, isStreaming, isUser, message.parts])
  const documents = React.useMemo<readonly DocumentAttachment[]>(() => {
    let result: DocumentAttachment[] | null = null
    for (const part of message.parts) {
      if (part.type !== 'data-document') continue
      result ??= []
      result.push(formatDocumentAttachment(part.data))
    }
    return result ?? EMPTY_DOCUMENTS
  }, [message.parts])
  const copyText = React.useMemo(() => {
    if (!isUser && isStreaming) return ''
    if (documents.length === 0) return text
    return [
      text,
      documents.map(({ name, size }) => `Attached document: ${name} (${size})`).join('\n')
    ]
      .filter(Boolean)
      .join('\n\n')
  }, [documents, isStreaming, isUser, text])
  const completionState = message.metadata?.completionState
  const canCopy =
    !isStreaming && copyText.trim().length > 0 && (isUser || completionState === 'complete')
  const showInspectContext =
    !isUser && !isStreaming && Boolean(onInspectContext) && assistantBlocks.length > 0
  const hasFooterActions = canCopy || showInspectContext

  // Keep copy confirmation transient so repeated copies retain clear feedback.
  React.useEffect(() => {
    if (copyState !== 'copied' && copyState !== 'failed') return

    const timeoutId = window.setTimeout(() => setCopyState('idle'), 2_000)
    return () => window.clearTimeout(timeoutId)
  }, [copyState])

  const handleCopy = async (): Promise<void> => {
    if (copyState === 'copying') return
    setCopyState('copying')
    try {
      await navigator.clipboard.writeText(copyText)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
  }
  const copyAction = canCopy && (
    <>
      <IconTooltipButton
        className="rounded-lg text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-ui-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100"
        icon={
          <IconSwap
            from={<CopyIcon aria-hidden="true" />}
            state={copyState === 'copied' ? 'to' : 'from'}
            to={<CheckIcon aria-hidden="true" className="text-success" />}
          />
        }
        ink={false}
        label="Copy message"
        size="icon-xs"
        tooltip={copyState === 'copied' ? 'Copied' : 'Copy message'}
        onClick={() => void handleCopy()}
      />
      {copyState === 'failed' && (
        <span className="text-xs text-destructive" role="status">
          Could not copy. Try again.
        </span>
      )}
      {copyState === 'copied' && (
        <span className="sr-only" role="status">
          Copied
        </span>
      )}
    </>
  )
  const hideActions = !showActions && copyState === 'idle'

  return (
    <Message align={isUser ? 'end' : 'start'}>
      <MessageContent className={isUser ? 'gap-1.5' : 'gap-2.5'}>
        {label && (
          <MessageHeader
            className={cn(
              'px-0 text-[length:var(--type-micro)] font-medium tracking-eyebrow uppercase',
              label === 'Question for parent' ? 'text-brand-ink' : 'text-text-tertiary'
            )}
          >
            {label}
          </MessageHeader>
        )}
        {documents.length > 0 ? (
          <AttachmentGroup aria-label="Attached documents">
            {documents.map(({ name, size }, index) => (
              <Attachment key={`${message.id}-${index}`} size="sm" className="max-w-72">
                <AttachmentMedia>
                  <FileTextIcon aria-hidden="true" />
                </AttachmentMedia>
                <AttachmentContent>
                  <AttachmentTitle title={name}>{name}</AttachmentTitle>
                  <AttachmentDescription className="tabular-nums">{size}</AttachmentDescription>
                </AttachmentContent>
              </Attachment>
            ))}
          </AttachmentGroup>
        ) : null}
        {!isUser
          ? assistantBlocks.map((block, index) => (
              <div className="min-w-0" key={`${message.id}-${index}`}>
                {block.type === 'steering' ? (
                  <SteeringReceiptRow receipt={block.receipt} />
                ) : block.type === 'activity' ? (
                  <AgentActivityTimeline
                    id={`${message.id}-${index}`}
                    sessionId={sessionId}
                    // Any later block — interim or final text — closed this step,
                    // so it settles instead of staying live for the rest of the turn.
                    isSettled={index < assistantBlocks.length - 1}
                    isStreaming={isStreaming}
                    isRetrying={isStreaming && Boolean(feedback)}
                    parts={block.parts}
                    onOpenAgent={onOpenAgent}
                  />
                ) : (
                  <Bubble align="start" ink={false} variant="ghost" className="w-full">
                    <BubbleContent className="w-full px-0 py-0 chat-reply-type text-text-primary">
                      <div data-testid="answer-content">
                        {/* Only the tail block still streams; settled interim
                            text must not carry the live caret. */}
                        <MessageText
                          isStreaming={
                            isStreaming && !feedback && index === assistantBlocks.length - 1
                          }
                          text={block.text}
                        />
                      </div>
                    </BubbleContent>
                  </Bubble>
                )}
              </div>
            ))
          : null}
        {!isUser && isStreaming && !feedback && !assistantBlocks.length && !documents.length ? (
          <AgentLoadingIndicator label={pendingLabel} />
        ) : null}
        {isUser && (text || !documents.length) ? (
          <Bubble
            align="end"
            ink={true}
            seed={message.id}
            variant="muted"
            className="[--ll-paper-shade:var(--chat-user)] *:data-[slot=bubble-content]:bg-chat-user *:data-[slot=bubble-content]:text-chat-user-foreground *:data-[slot=bubble-content]:data-ink-ready:bg-transparent"
          >
            <BubbleContent className="rounded-(--radius-message) border-0 px-(--chat-bubble-px,1.125rem) py-(--chat-bubble-py,0.6875rem) text-[length:clamp(0.875rem,calc(var(--chat-reply-size,15.5px)*0.96),1.125rem)] leading-[1.6]">
              <UserMessageText key={message.id} text={text} />
            </BubbleContent>
          </Bubble>
        ) : null}
        {feedback ??
          (!isUser && message.metadata?.completionState === 'stopped' ? (
            <div className="chat-process-row" role="status">
              <span aria-hidden="true" className="chat-process-row__node">
                <CircleMinusIcon className="size-3.5" />
              </span>
              <p className="chat-process-row__label">Response stopped</p>
            </div>
          ) : null)}
        {!isUser ? (
          hasFooterActions ? (
            <MessageFooter
              className={cn(
                '-ml-1.5 min-h-6 gap-0.5 text-text-tertiary transition-opacity duration-150 ease-ui-out motion-reduce:transition-none',
                hideActions &&
                  '[@media(hover:hover)]:opacity-0 group-hover/message:opacity-100 focus-within:opacity-100'
              )}
            >
              {copyAction}
              {canCopy && text ? <SpeechButton text={text} /> : null}
              {showInspectContext && onInspectContext ? (
                <Button
                  className="ml-1 h-6 gap-1 rounded-md px-1.5 text-[11px] font-normal text-text-tertiary hover:bg-surface-hover hover:text-text-primary"
                  ink={false}
                  size="xs"
                  type="button"
                  variant="ghost"
                  onClick={onInspectContext}
                >
                  <span>Inspect context</span>
                  <ArrowUpRightIcon aria-hidden="true" className="size-3" />
                </Button>
              ) : null}
            </MessageFooter>
          ) : (
            /* Reserve the footer's vertical slot while streaming so settling causes zero layout jump. */
            <MessageFooter
              aria-hidden="true"
              className="pointer-events-none invisible -ml-1.5 min-h-6 gap-0.5"
            />
          )
        ) : (
          canCopy && (
            <MessageFooter
              className={cn(
                'min-h-6 gap-0.5 text-text-tertiary transition-opacity duration-150 ease-ui-out motion-reduce:transition-none',
                hideActions &&
                  '[@media(hover:hover)]:opacity-0 group-hover/message:opacity-100 focus-within:opacity-100'
              )}
            >
              {copyAction}
            </MessageFooter>
          )
        )}
      </MessageContent>
    </Message>
  )
}

const ChatMessage = React.memo(ChatMessageComponent)

export { ChatMessage }
