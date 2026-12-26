import type { SteeringReceipt, ToolPermissionData } from '@mico/protocol'
import type { MicoUIMessage } from '@renderer/types/chat'
import { formatCompactBytes, utf8ByteLength } from '@renderer/utils/format-bytes'
import type { AgentActivityPart, ToolActivityPart } from './agent-activity'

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
      previous.statusOnly === next.statusOnly &&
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

export {
  type AssistantBlock,
  type AssistantPartsCache,
  createAssistantPartsCache,
  type DocumentAttachment,
  EMPTY_ASSISTANT_BLOCKS,
  formatDocumentAttachment,
  groupAssistantParts
}
