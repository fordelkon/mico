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
  settledBlockCount: number
  settledPartCount: number
  settledPrefixParts: ReadonlyArray<AssistantSourcePart> | null
  settledPrefixTextSnapshots: ReadonlyMap<number, string> | null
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
  return {
    blocks: EMPTY_ASSISTANT_BLOCKS,
    parts: null,
    settledBlockCount: 0,
    settledPartCount: 0,
    settledPrefixParts: null,
    settledPrefixTextSnapshots: null
  }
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

function canReuseSettledPrefix(
  parts: ReadonlyArray<AssistantSourcePart>,
  cache: AssistantPartsCache
): boolean {
  const { settledPartCount, settledBlockCount, settledPrefixParts, settledPrefixTextSnapshots } =
    cache
  if (settledPartCount <= 0 || settledBlockCount <= 0 || !settledPrefixParts) return false
  if (parts.length < settledPartCount) return false
  for (let index = 0; index < settledPartCount; index += 1) {
    const current = parts[index]
    if (current !== settledPrefixParts[index]) return false
    if (current.type === 'text') {
      const expectedText = settledPrefixTextSnapshots?.get(index)
      if (expectedText !== undefined && current.text !== expectedText) return false
    } else if (isActivityPart(current) && !isSettledActivityPart(current)) {
      return false
    }
  }
  return true
}

type SettledPrefixSnapshot = {
  readonly settledBlockCount: number
  readonly settledPartCount: number
  readonly settledPrefixParts: ReadonlyArray<AssistantSourcePart> | null
  readonly settledPrefixTextSnapshots: ReadonlyMap<number, string> | null
}

function computeSettledPrefix(
  parts: ReadonlyArray<AssistantSourcePart>,
  blockStartPartIndices: readonly number[],
  finalBlocks: readonly AssistantBlock[]
): SettledPrefixSnapshot {
  // Every block strictly before the final block is closed by a subsequent block.
  // Advance settledBlockCount across contiguous leading closed blocks whose
  // activity parts are all settled so streaming ticks skip re-grouping them.
  let settledBlockCount = 0
  const maxSettledBlocks = Math.max(0, finalBlocks.length - 1)
  for (let blockIndex = 0; blockIndex < maxSettledBlocks; blockIndex += 1) {
    const block = finalBlocks[blockIndex]
    if (block.type === 'activity' && !block.parts.every(isSettledActivityPart)) {
      break
    }
    settledBlockCount = blockIndex + 1
  }

  if (settledBlockCount === 0) {
    return {
      settledBlockCount: 0,
      settledPartCount: 0,
      settledPrefixParts: null,
      settledPrefixTextSnapshots: null
    }
  }

  const settledPartCount = blockStartPartIndices[settledBlockCount] ?? 0
  if (settledPartCount <= 0) {
    return {
      settledBlockCount: 0,
      settledPartCount: 0,
      settledPrefixParts: null,
      settledPrefixTextSnapshots: null
    }
  }

  const settledPrefixParts = parts.slice(0, settledPartCount)
  let textSnapshots: Map<number, string> | null = null
  for (let index = 0; index < settledPartCount; index += 1) {
    const part = settledPrefixParts[index]
    if (part.type === 'text') {
      textSnapshots ??= new Map()
      textSnapshots.set(index, part.text)
    }
  }

  return {
    settledBlockCount,
    settledPartCount,
    settledPrefixParts,
    settledPrefixTextSnapshots: textSnapshots
  }
}

type BuildBlocksResult = {
  readonly blockStartPartIndices: number[]
  readonly rawBlocks: AssistantBlock[]
  readonly referencedPrefixTool: boolean
}

function buildBlocksFromIndex(
  parts: ReadonlyArray<AssistantSourcePart>,
  startPartIndex: number,
  prefixBlocks: readonly AssistantBlock[]
): BuildBlocksResult {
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

  const rawBlocks: AssistantBlock[] = prefixBlocks.slice()
  const blockStartPartIndices: number[] = Array.from({ length: prefixBlocks.length }, () => 0)
  let referencedPrefixTool = false

  for (let partIndex = startPartIndex; partIndex < parts.length; partIndex += 1) {
    const part = parts[partIndex]
    if (isActivityPart(part)) {
      // Snapshot in-flight activity parts so in-place SDK stream mutations do not alias
      // previously reconciled renders, while settled parts keep zero-copy identity.
      const settled = isSettledActivityPart(part)
      const entryPart: AgentActivityPart = settled ? part : { ...part }
      const previous = rawBlocks.at(-1)
      // Consecutive tool/reasoning events share one model step. Any text part is
      // body copy — interim or final — and closes the step before it.
      let activityBlock: Extract<AssistantBlock, { type: 'activity' }>
      if (previous?.type === 'activity' && rawBlocks.length > prefixBlocks.length) {
        activityBlock = previous
        activityBlock.parts.push(entryPart)
      } else {
        activityBlock = { parts: [entryPart], type: 'activity' }
        rawBlocks.push(activityBlock)
        blockStartPartIndices.push(partIndex)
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
      blockStartPartIndices.push(partIndex)
    } else if (part.type === 'data-tool-permission') {
      const target = getMutableTool(part.data.toolCallId)
      if (target) {
        target.permission = part.data
      } else if (startPartIndex > 0) {
        referencedPrefixTool = true
        break
      }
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
          const chunks = liveOutput.chunks ? [...liveOutput.chunks] : []
          const lastChunk = chunks.at(-1)
          if (lastChunk && lastChunk.stream === part.data.stream) {
            chunks[chunks.length - 1] = {
              stream: lastChunk.stream,
              text: lastChunk.text + part.data.delta
            }
          } else {
            chunks.push({ stream: part.data.stream, text: part.data.delta })
          }
          liveOutput.chunks = chunks
        }
        liveOutput.lastStream = part.data.stream
        target.liveOutput = liveOutput
      } else if (startPartIndex > 0) {
        referencedPrefixTool = true
        break
      }
    } else if (part.type === 'text') {
      // An empty text part (a block the model started but never filled) must not
      // close the current agent run or render as an invisible body block.
      if (!part.text) continue
      const previous = rawBlocks.at(-1)

      if (previous?.type === 'text' && rawBlocks.length > prefixBlocks.length) {
        previous.text += part.text
      } else {
        rawBlocks.push({ text: part.text, type: 'text' })
        blockStartPartIndices.push(partIndex)
      }
    }
  }

  return { blockStartPartIndices, rawBlocks, referencedPrefixTool }
}

function groupAssistantParts(
  parts: ReadonlyArray<AssistantSourcePart>,
  cache?: AssistantPartsCache
): AssistantBlock[] {
  if (cache && cache.parts === parts) return cache.blocks

  const reusePrefix = cache !== undefined && canReuseSettledPrefix(parts, cache)
  const reusedBlockCount = reusePrefix ? cache.settledBlockCount : 0
  const startPartIndex = reusePrefix ? cache.settledPartCount : 0
  const prefixBlocks = reusePrefix
    ? cache.blocks.slice(0, reusedBlockCount)
    : EMPTY_ASSISTANT_BLOCKS

  let built = buildBlocksFromIndex(parts, startPartIndex, prefixBlocks)
  let effectiveReusedCount = reusedBlockCount
  if (built.referencedPrefixTool) {
    effectiveReusedCount = 0
    built = buildBlocksFromIndex(parts, 0, EMPTY_ASSISTANT_BLOCKS)
  }

  if (!cache) return built.rawBlocks

  const { rawBlocks, blockStartPartIndices } = built
  const previousBlocks = cache.blocks
  let allBlocksReused = previousBlocks.length === rawBlocks.length
  const reconciledBlocks = rawBlocks.map((block, index) => {
    if (index < effectiveReusedCount) return block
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

  if (effectiveReusedCount > 0 && finalBlocks.length - 1 === effectiveReusedCount) {
    // Prefix boundary unchanged — keep existing settled prefix snapshot without slicing.
    return finalBlocks
  }

  if (effectiveReusedCount === 0) {
    const nextPrefix = computeSettledPrefix(parts, blockStartPartIndices, finalBlocks)
    cache.settledBlockCount = nextPrefix.settledBlockCount
    cache.settledPartCount = nextPrefix.settledPartCount
    cache.settledPrefixParts = nextPrefix.settledPrefixParts
    cache.settledPrefixTextSnapshots = nextPrefix.settledPrefixTextSnapshots
  } else {
    // Recompute settled prefix across newly closed blocks beyond the previous boundary.
    let nextSettledBlocks = effectiveReusedCount
    const maxSettledBlocks = Math.max(0, finalBlocks.length - 1)
    for (let blockIndex = effectiveReusedCount; blockIndex < maxSettledBlocks; blockIndex += 1) {
      const block = finalBlocks[blockIndex]
      if (block.type === 'activity' && !block.parts.every(isSettledActivityPart)) {
        break
      }
      nextSettledBlocks = blockIndex + 1
    }
    if (nextSettledBlocks > effectiveReusedCount) {
      const nextPartCount = blockStartPartIndices[nextSettledBlocks] ?? 0
      if (nextPartCount > cache.settledPartCount) {
        const nextPrefixParts = parts.slice(0, nextPartCount)
        let textSnapshots: Map<number, string> | null = null
        for (let index = 0; index < nextPartCount; index += 1) {
          const part = nextPrefixParts[index]
          if (part.type === 'text') {
            textSnapshots ??= new Map()
            textSnapshots.set(index, part.text)
          }
        }
        cache.settledBlockCount = nextSettledBlocks
        cache.settledPartCount = nextPartCount
        cache.settledPrefixParts = nextPrefixParts
        cache.settledPrefixTextSnapshots = textSnapshots
      }
    }
  }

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
