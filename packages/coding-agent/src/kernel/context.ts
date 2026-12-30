import { TextGeneration } from '@mico/agent-core'
import type { ChatProvider, ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import { findSafeCutPoint } from '../context/compaction/cut-point'
import { generateCompactionSummary } from '../context/compaction/summarizer'
import { estimatePreparedContextTokens } from '../context/context-estimator'
import { buildSystemPrompt, type PromptSection, type ToolPromptInfo } from '../prompt/system-prompt'
import { loadRootProjectGuidance } from '../workspace/project-guidance'
import type { PluginHost } from './plugin'
import type {
  KernelCompactionResult,
  KernelCompactOptions,
  KernelContextOptions,
  KernelSessionStore,
  PluginContext
} from './types'

interface ContextBuildInput {
  readonly cwd: string | null
  readonly tools: readonly ToolPromptInfo[]
  readonly pluginSections: readonly PromptSection[]
  readonly options: KernelContextOptions
}

/**
 * Prefix-immutable Ring 1 system prompt assembly and safe cut-point compaction pipeline
 * (preserves ADR-005 cache-prefix and tool-pair safety invariants without bloating the core).
 */
class KernelContextPipeline {
  private readonly textGeneration = new TextGeneration()

  async buildSystemMessage(input: ContextBuildInput): Promise<ChatProviderMessage> {
    const sections: PromptSection[] = [...input.pluginSections]
    let guidanceText = input.options.projectGuidance
    if (guidanceText === undefined && input.options.discoverGuidance && input.cwd !== null) {
      const discovered = await loadRootProjectGuidance(input.cwd)
      if (discovered.content) guidanceText = discovered.content
    }
    if (guidanceText?.trim()) {
      sections.push({
        id: 'project-guidance',
        heading: 'Project Guidance',
        content: guidanceText.trim(),
        priority: 20
      })
    }

    const promptText = buildSystemPrompt({
      preset: 'minimal',
      cwd: input.cwd,
      tools: input.tools,
      customSections: sections,
      appendText: input.options.appendSystemPrompt,
      overrideSystemPrompt: input.options.systemPrompt
    })
    return {
      role: 'system',
      parts: [{ type: 'text', text: promptText }]
    }
  }

  async compact(input: {
    readonly sessionId: string
    readonly store: KernelSessionStore
    readonly provider: ChatProvider
    readonly thinkingEffort: ThinkingSelection
    readonly plugins: PluginHost
    readonly pluginContext: PluginContext
    readonly maxSummaryChars?: number
    readonly options?: KernelCompactOptions
  }): Promise<KernelCompactionResult> {
    const snapshot = await input.store.loadSnapshot()
    const messages = snapshot.messages
    if (messages.length === 0) {
      return {
        compacted: false,
        tokensBefore: 0,
        readFiles: [],
        modifiedFiles: []
      }
    }

    const tokensBefore = estimatePreparedContextTokens(messages).estimatedInputTokens
    const beforeDecision = await input.plugins.runBeforeCompact(
      {
        sessionId: input.sessionId,
        messageCount: messages.length,
        estimatedTokens: tokensBefore
      },
      input.pluginContext
    )
    if (beforeDecision.cancel) {
      return {
        compacted: false,
        tokensBefore,
        readFiles: [],
        modifiedFiles: []
      }
    }

    const keepRecentTokens = input.options?.keepRecentTokens ?? 0
    const cut = findSafeCutPoint(messages, { keepRecentTokens })
    if (cut.toSummarize.length === 0) {
      return {
        compacted: false,
        tokensBefore,
        readFiles: [],
        modifiedFiles: []
      }
    }

    const customInstructionsParts: string[] = []
    if (input.options?.customInstructions?.trim()) {
      customInstructionsParts.push(input.options.customInstructions.trim())
    }
    if (beforeDecision.customInstructions?.trim()) {
      customInstructionsParts.push(beforeDecision.customInstructions.trim())
    }

    const compactionHandle = await input.store.beginCompaction?.({
      sessionId: input.sessionId,
      trigger: 'manual'
    })
    try {
      const generated = await generateCompactionSummary({
        provider: input.provider,
        textGeneration: this.textGeneration,
        messages: cut.toSummarize,
        thinkingEffort: input.thinkingEffort,
        signal: input.options?.signal ?? new AbortController().signal,
        maxSummaryChars: input.maxSummaryChars,
        customInstructions:
          customInstructionsParts.length > 0 ? customInstructionsParts.join('\n\n') : undefined
      })

      const keptEntryId = resolveFirstKeptEntryId(snapshot.tree, cut.toKeep.length)
      const entry = {
        type: 'compaction' as const,
        summary: generated.summary,
        firstKeptEntryId: keptEntryId,
        tokensBefore,
        trigger: 'manual' as const,
        readFiles: generated.fileOps.readFiles,
        modifiedFiles: generated.fileOps.modifiedFiles,
        pinnedConstraints: generated.pinnedConstraints
      }
      if (compactionHandle) {
        await compactionHandle.accept(entry)
      } else {
        await input.store.append(entry)
      }
      await input.store.flush?.()

      await input.plugins.runAfterCompact(
        {
          sessionId: input.sessionId,
          summary: generated.summary,
          readFiles: generated.fileOps.readFiles,
          modifiedFiles: generated.fileOps.modifiedFiles
        },
        input.pluginContext
      )

      return {
        compacted: true,
        summary: generated.summary,
        tokensBefore,
        readFiles: generated.fileOps.readFiles,
        modifiedFiles: generated.fileOps.modifiedFiles,
        pinnedConstraints: generated.pinnedConstraints
      }
    } catch (error) {
      await compactionHandle?.cancel()
      throw error
    }
  }

  dispose(): void {
    this.textGeneration.dispose()
  }

  async drain(): Promise<void> {
    await this.textGeneration.drain()
  }
}

function resolveFirstKeptEntryId(
  tree: Awaited<ReturnType<KernelSessionStore['loadSnapshot']>>['tree'],
  keptMessageCount: number
): string | null {
  if (!tree || keptMessageCount <= 0) return null
  const branch = tree.getBranch()
  const messageEntries = branch.filter((entry) => entry.type === 'message')
  const index = messageEntries.length - keptMessageCount
  if (index < 0 || index >= messageEntries.length) return null
  return messageEntries[index]?.id ?? null
}

export { KernelContextPipeline }
