import type { SteeringReceipt, ToolPermissionData } from '@mico/coding-agent/contracts'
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
  MessageFooter
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type { MicoUIMessage } from '@renderer/types/chat'
import { formatCompactBytes, utf8ByteLength } from '@renderer/utils/format-bytes'
import { ArrowUpRightIcon, CheckIcon, CircleMinusIcon, CopyIcon, FileTextIcon } from 'lucide-react'
import * as React from 'react'
import { Markdown } from '../../markdown/markdown'
import { useReadingPreferences } from '../../settings/appearances/reading-preferences'
import { SpeechButton } from '../../settings/chat/speech'
import {
  type AgentActivityPart,
  AgentActivityTimeline,
  AgentLoadingIndicator,
  type ToolActivityPart
} from './agent-activity'
import { SteeringReceiptRow } from './steering-receipts'

function MessageText({
  text,
  isStreaming
}: {
  text: string
  isStreaming: boolean
}): React.JSX.Element {
  const { markdown } = useReadingPreferences()
  return markdown ? (
    <Markdown text={text} isStreaming={isStreaming} />
  ) : (
    <div className="whitespace-pre-wrap wrap-break-word">{text}</div>
  )
}

type ChatMessageProps = {
  message: MicoUIMessage
  isStreaming: boolean
  feedback?: React.ReactNode
  onInspectContext?: () => void
  pendingLabel?: string
  showActions?: boolean
}

type AssistantBlock =
  | { type: 'steering'; receipt: SteeringReceipt }
  | { parts: AgentActivityPart[]; type: 'activity' }
  | { text: string; type: 'text' }

type ActivitySourcePart = Extract<
  MicoUIMessage['parts'][number],
  { type: 'reasoning' } | { type: 'dynamic-tool' }
>
type AssistantSourcePart = MicoUIMessage['parts'][number]
type DocumentPartData = Extract<AssistantSourcePart, { type: 'data-document' }>['data']
type ToolOutputDeltaPart = Extract<AssistantSourcePart, { type: 'data-tool-output-delta' }>

type AssistantPartsCache = {
  blocks: AssistantBlock[]
  parts: ReadonlyArray<AssistantSourcePart> | null
}

type CachedDocumentSize = {
  size: string
  text: string
}

type DocumentAttachment = {
  name: string
  size: string
}

const EMPTY_ASSISTANT_BLOCKS: AssistantBlock[] = []
const documentSizeCache = new WeakMap<DocumentPartData, CachedDocumentSize>()

function createAssistantPartsCache(): AssistantPartsCache {
  return { blocks: EMPTY_ASSISTANT_BLOCKS, parts: null }
}

function formatDocumentAttachment(data: DocumentPartData): DocumentAttachment {
  const cached = documentSizeCache.get(data)
  if (cached && cached.text === data.text) {
    return { name: data.name, size: cached.size }
  }

  const size = formatCompactBytes(utf8ByteLength(data.text))
  documentSizeCache.set(data, { size, text: data.text })
  return { name: data.name, size }
}

function isActivityPart(part: AssistantSourcePart): part is ActivitySourcePart {
  return part.type === 'reasoning' || part.type === 'dynamic-tool'
}

function isToolOutputDeltaPart(part: AssistantSourcePart): part is ToolOutputDeltaPart {
  return part.type === 'data-tool-output-delta'
}

function isSameOutputChunks(
  previous: NonNullable<ToolActivityPart['liveOutput']>['chunks'],
  next: NonNullable<ToolActivityPart['liveOutput']>['chunks']
): boolean {
  if (previous === next) return true
  if (!previous || !next || previous.length !== next.length) return false
  return previous.every(
    (chunk, index) => chunk.stream === next[index].stream && chunk.text === next[index].text
  )
}

function isSameLiveOutput(
  previous: ToolActivityPart['liveOutput'],
  next: ToolActivityPart['liveOutput']
): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  return (
    previous.preview === next.preview &&
    previous.stdout === next.stdout &&
    previous.stderr === next.stderr &&
    previous.lastStream === next.lastStream &&
    isSameOutputChunks(previous.chunks, next.chunks)
  )
}

function isSamePermission(
  previous: ToolPermissionData | undefined,
  next: ToolPermissionData | undefined
): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  return (
    previous.approvalId === next.approvalId &&
    previous.state === next.state &&
    previous.reason === next.reason
  )
}

function areActivityPartsEqual(previous: AgentActivityPart, next: AgentActivityPart): boolean {
  if (previous === next) return true
  if (previous.type !== next.type) return false
  if (previous.type === 'reasoning' && next.type === 'reasoning') {
    return previous.text === next.text && previous.state === next.state
  }
  if (previous.type === 'dynamic-tool' && next.type === 'dynamic-tool') {
    return (
      previous.toolCallId === next.toolCallId &&
      previous.toolName === next.toolName &&
      previous.state === next.state &&
      previous.input === next.input &&
      ('output' in previous ? previous.output : undefined) ===
        ('output' in next ? next.output : undefined) &&
      ('errorText' in previous ? previous.errorText : undefined) ===
        ('errorText' in next ? next.errorText : undefined) &&
      isSamePermission(previous.permission, next.permission) &&
      isSameLiveOutput(previous.liveOutput, next.liveOutput)
    )
  }
  return false
}

function reconcileActivityBlock(
  previous: Extract<AssistantBlock, { type: 'activity' }>,
  next: Extract<AssistantBlock, { type: 'activity' }>
): Extract<AssistantBlock, { type: 'activity' }> {
  let previousToolsById: Map<string, ToolActivityPart> | null = null
  const getPreviousTool = (toolCallId: string): ToolActivityPart | undefined => {
    if (!previousToolsById) {
      previousToolsById = new Map()
      for (const part of previous.parts) {
        if (part.type === 'dynamic-tool') previousToolsById.set(part.toolCallId, part)
      }
    }
    return previousToolsById.get(toolCallId)
  }

  let allReused = previous.parts.length === next.parts.length
  const reconciledParts: AgentActivityPart[] = next.parts.map((nextPart, index) => {
    const candidateAtIndex = previous.parts[index]
    if (candidateAtIndex && areActivityPartsEqual(candidateAtIndex, nextPart)) {
      return candidateAtIndex
    }
    if (nextPart.type === 'dynamic-tool') {
      const candidateById = getPreviousTool(nextPart.toolCallId)
      if (candidateById && areActivityPartsEqual(candidateById, nextPart)) {
        allReused = false
        return candidateById
      }
    }
    allReused = false
    return nextPart
  })

  return allReused ? previous : { parts: reconciledParts, type: 'activity' }
}

function isSettledActivityPart(part: ActivitySourcePart): boolean {
  if (part.type === 'reasoning') return part.state === 'done'
  return (
    part.state === 'output-available' ||
    part.state === 'output-error' ||
    part.state === 'output-denied'
  )
}

function groupAssistantParts(
  parts: ReadonlyArray<AssistantSourcePart>,
  cache?: AssistantPartsCache
): AssistantBlock[] {
  if (cache && cache.parts === parts) return cache.blocks

  const toolsById = new Map<
    string,
    { block: Extract<AssistantBlock, { type: 'activity' }>; index: number }
  >()
  const clonedToolIds = new Set<string>()

  const getMutableTool = (toolCallId: string): ToolActivityPart | undefined => {
    const entry = toolsById.get(toolCallId)
    if (!entry) return undefined
    const existing = entry.block.parts[entry.index]
    if (existing.type !== 'dynamic-tool') return undefined
    if (clonedToolIds.has(toolCallId)) return existing

    // Accumulated output belongs to this render, never to the provider's message object.
    const cloned: ToolActivityPart = { ...existing }
    entry.block.parts[entry.index] = cloned
    clonedToolIds.add(toolCallId)
    return cloned
  }

  const rawBlocks: AssistantBlock[] = []
  for (const part of parts) {
    if (isActivityPart(part)) {
      // Snapshot in-flight activity parts so in-place SDK stream mutations do not alias
      // previously reconciled renders, while settled parts keep zero-copy identity.
      const settled = isSettledActivityPart(part)
      const entryPart: AgentActivityPart = settled ? part : { ...part }
      const previous = rawBlocks.at(-1)
      // Consecutive tool/reasoning events share one model step. Any text part is
      // body copy — interim or final — and closes the step before it.
      let activityBlock: Extract<AssistantBlock, { type: 'activity' }>
      if (previous?.type === 'activity') {
        activityBlock = previous
        activityBlock.parts.push(entryPart)
      } else {
        activityBlock = { parts: [entryPart], type: 'activity' }
        rawBlocks.push(activityBlock)
      }
      if (entryPart.type === 'dynamic-tool') {
        toolsById.set(entryPart.toolCallId, {
          block: activityBlock,
          index: activityBlock.parts.length - 1
        })
        if (!settled) clonedToolIds.add(entryPart.toolCallId)
      }
    } else if (part.type === 'data-steering') {
      rawBlocks.push({ type: 'steering', receipt: part.data })
    } else if (part.type === 'data-tool-permission') {
      const target = getMutableTool(part.data.toolCallId)
      if (target) target.permission = part.data
    } else if (isToolOutputDeltaPart(part)) {
      const target = getMutableTool(part.data.toolCallId)
      if (target) {
        const liveOutput = target.liveOutput ?? {
          preview: '',
          stderr: '',
          stdout: ''
        }
        liveOutput[part.data.stream] += part.data.delta
        if (
          (part.data.stream === 'stdout' || part.data.stream === 'stderr') &&
          part.data.delta.length > 0
        ) {
          const chunks = liveOutput.chunks ?? []
          const lastChunk = chunks.at(-1)
          if (lastChunk && lastChunk.stream === part.data.stream) {
            lastChunk.text += part.data.delta
          } else {
            chunks.push({ stream: part.data.stream, text: part.data.delta })
          }
          liveOutput.chunks = chunks
        }
        liveOutput.lastStream = part.data.stream
        target.liveOutput = liveOutput
      }
    } else if (part.type === 'text') {
      // An empty text part (a block the model started but never filled) must not
      // close the current agent run or render as an invisible body block.
      if (!part.text) continue
      const previous = rawBlocks.at(-1)

      if (previous?.type === 'text') previous.text += part.text
      else rawBlocks.push({ text: part.text, type: 'text' })
    }
  }

  if (!cache) return rawBlocks

  const previousBlocks = cache.blocks
  let allBlocksReused = previousBlocks.length === rawBlocks.length
  const reconciledBlocks = rawBlocks.map((block, index) => {
    const previous = previousBlocks[index]
    if (previous && previous.type === block.type) {
      if (previous.type === 'steering' && block.type === 'steering') {
        if (previous.receipt === block.receipt) return previous
      } else if (previous.type === 'text' && block.type === 'text') {
        if (previous.text === block.text) return previous
      } else if (previous.type === 'activity' && block.type === 'activity') {
        const reconciled = reconcileActivityBlock(previous, block)
        if (reconciled === previous) return previous
        allBlocksReused = false
        return reconciled
      }
    }
    allBlocksReused = false
    return block
  })

  const finalBlocks = allBlocksReused ? previousBlocks : reconciledBlocks
  cache.parts = parts
  cache.blocks = finalBlocks
  return finalBlocks
}

function ChatMessageComponent({
  message,
  isStreaming,
  feedback,
  onInspectContext,
  pendingLabel,
  showActions = false
}: ChatMessageProps): React.JSX.Element {
  const [copyState, setCopyState] = React.useState<'idle' | 'copied'>('idle')
  const [partsCache] = React.useState(createAssistantPartsCache)
  const isUser = message.role === 'user'
  const assistantBlocks = React.useMemo(
    () => (isUser ? EMPTY_ASSISTANT_BLOCKS : groupAssistantParts(message.parts, partsCache)),
    [isUser, message.parts, partsCache]
  )
  const text = React.useMemo(
    () =>
      isUser
        ? message.parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('')
        : assistantBlocks
            .filter(
              (block): block is Extract<AssistantBlock, { type: 'text' }> => block.type === 'text'
            )
            .map((block) => block.text)
            .join('\n\n'),
    [assistantBlocks, isUser, message.parts]
  )
  const documents = React.useMemo(
    () =>
      message.parts
        .filter((part) => part.type === 'data-document')
        .map(({ data }) => formatDocumentAttachment(data)),
    [message.parts]
  )
  const copyText = React.useMemo(
    () =>
      [text, documents.map(({ name, size }) => `Attached document: ${name} (${size})`).join('\n')]
        .filter(Boolean)
        .join('\n\n'),
    [documents, text]
  )
  const completionState = message.metadata?.completionState
  const canCopy =
    !isStreaming && copyText.trim().length > 0 && (isUser || completionState === 'complete')
  const showInspectContext =
    !isUser && !isStreaming && Boolean(onInspectContext) && assistantBlocks.length > 0
  const hasFooterActions = canCopy || showInspectContext

  // Keep copy confirmation transient so repeated copies retain clear feedback.
  React.useEffect(() => {
    if (copyState !== 'copied') return

    const timeoutId = window.setTimeout(() => setCopyState('idle'), 2_000)
    return () => window.clearTimeout(timeoutId)
  }, [copyState])

  const handleCopy = React.useCallback((): void => {
    void navigator.clipboard.writeText(copyText).then(
      () => setCopyState('copied'),
      () => setCopyState('idle')
    )
  }, [copyText])

  return (
    <Message align={isUser ? 'end' : 'start'}>
      <MessageContent className={isUser ? 'gap-1.5' : 'gap-2.5'}>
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
                    // Any later block — interim or final text — closed this step,
                    // so it settles instead of staying live for the rest of the turn.
                    isSettled={index < assistantBlocks.length - 1}
                    isStreaming={isStreaming}
                    isRetrying={isStreaming && Boolean(feedback)}
                    parts={block.parts}
                  />
                ) : (
                  <Bubble align="start" ink={false} variant="ghost" className="w-full">
                    <BubbleContent className="chat-assistant-prose w-full px-0 py-0 chat-reply-type text-text-primary">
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
              <div data-testid="answer-content">
                <MessageText isStreaming={isStreaming} text={text} />
              </div>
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
                !showActions &&
                  '[@media(hover:hover)]:opacity-0 group-hover/message:opacity-100 focus-within:opacity-100'
              )}
            >
              {canCopy && (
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
                  onClick={handleCopy}
                />
              )}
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
                !showActions &&
                  '[@media(hover:hover)]:opacity-0 group-hover/message:opacity-100 focus-within:opacity-100'
              )}
            >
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
                onClick={handleCopy}
              />
            </MessageFooter>
          )
        )}
      </MessageContent>
    </Message>
  )
}

const ChatMessage = React.memo(ChatMessageComponent)

export { ChatMessage }
