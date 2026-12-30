import { SESSION_TITLE_INSTRUCTIONS } from '../prompt/title-instructions'
import type { ChatProvider, ThinkingSelection } from '@mico/ai-providers'
import { resolveEffectiveThinkingEffort } from '../models/model-profile'
import type { SessionSummary } from '@mico/protocol'
import { prepareTextInput } from '../context/compaction/text-input'
import type { TextGeneration } from '@mico/agent-core'

const DEFAULT_SESSION_TITLE = 'New chat'
const MAX_SESSION_TITLE_CHARS = 50
const MAX_GENERATED_TITLE_CHARS = 4096

type SessionTitleUpdate = { sessionId: string; title: string }

type TitleGenerationRequest = {
  sessionId: string
  provider: ChatProvider
  sourceText: string
  signal: AbortSignal
  onTitleUpdated?: (update: SessionTitleUpdate) => void
}

type TitleOptions = {
  enabled: boolean
  instructions: string
  thinkingEffort?: ThinkingSelection
  resolveProvider?: () => ChatProvider
}
interface TitleGeneratorDependencies {
  getTitleOptions?: () => TitleOptions
  textGeneration: TextGeneration
  renameIfCurrentTitle: (
    sessionId: string,
    currentTitle: string,
    title: string
  ) => SessionSummary | null
}

/**
 * Owns session title generation: when it runs (first turn only, once per
 * session), how the stream is normalized, and how the rename is persisted.
 * Title generation is best-effort and must never affect the user-visible chat
 * response.
 */
class TitleGenerator {
  readonly #getTitleOptions?: () => TitleOptions
  readonly #renameIfCurrentTitle: TitleGeneratorDependencies['renameIfCurrentTitle']
  readonly #textGeneration: TextGeneration
  readonly #generatingSessions = new Set<string>()

  constructor(dependencies: TitleGeneratorDependencies) {
    this.#getTitleOptions = dependencies.getTitleOptions
    this.#renameIfCurrentTitle = dependencies.renameIfCurrentTitle
    this.#textGeneration = dependencies.textGeneration
  }

  maybeGenerate(request: TitleGenerationRequest): void {
    if (!request.sourceText || this.#generatingSessions.has(request.sessionId)) return

    this.#generatingSessions.add(request.sessionId)
    void this.#generate(request).finally(() => {
      this.#generatingSessions.delete(request.sessionId)
    })
  }

  async #generate({
    sessionId,
    provider,
    sourceText,
    signal,
    onTitleUpdated
  }: TitleGenerationRequest): Promise<void> {
    try {
      const options = this.#getTitleOptions?.()
      if (options && !options.enabled) return
      let titleProvider = provider
      if (options?.resolveProvider) {
        try {
          titleProvider = options.resolveProvider()
        } catch {
          titleProvider = provider
        }
      }
      const effort = options?.thinkingEffort ?? 'none'
      const request = prepareTextInput({
        purpose: 'text',
        thinkingEffort:
          effort === 'none' || effort === 'default'
            ? effort
            : await resolveEffectiveThinkingEffort(titleProvider, effort),
        instructions: options?.instructions.trim()
          ? SESSION_TITLE_INSTRUCTIONS + '\n' + options.instructions
          : SESSION_TITLE_INSTRUCTIONS,
        text: sourceText,
        signal
      })
      const generated = await this.#textGeneration.generate({
        provider: titleProvider,
        request,
        maxOutputChars: MAX_GENERATED_TITLE_CHARS
      })
      const title = normalizeGeneratedTitle(generated)
      if (title && !signal.aborted) {
        const renamed = this.#renameIfCurrentTitle(sessionId, DEFAULT_SESSION_TITLE, title)
        if (renamed) onTitleUpdated?.({ sessionId, title: renamed.title })
      }
    } catch {
      // Best-effort: failures are swallowed by contract.
    }
  }
}

function normalizeGeneratedTitle(value: string): string | null {
  const title = value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^(?:title|标题)\s*[:：]\s*/i, '')
    .trim()
    .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '')
    .replace(/[.!?。！？]+$/g, '')
    .trim()
  return title ? Array.from(title).slice(0, MAX_SESSION_TITLE_CHARS).join('') : null
}

export { TitleGenerator }
export type { SessionTitleUpdate, TitleOptions }
