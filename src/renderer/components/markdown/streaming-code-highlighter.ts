import { CodeToTokenTransformStream } from '@shikijs/stream'
import type { HighlighterCore, ThemedToken } from 'shiki/core'
import {
  type CodeHighlightThemes,
  cacheStaticTokens,
  DEFAULT_THEMES,
  ensureLanguageLoaded,
  getCachedStaticTokens,
  getPooledHighlighter,
  highlightCodeStatic,
  highlightCodeSync,
  setCachedStaticTokens,
  tokenizeCode
} from './streaming-code-highlighter-pool'
import {
  applyStreamingToken,
  compactAndCoalesceLines,
  getTokenLines,
  type HighlightSession,
  isAppendOnly,
  splitStableCode
} from './streaming-code-token-lines'

type StreamingCodeHighlightInput = {
  code: string
  isStreaming: boolean
  language?: string
}

type StreamingCodeHighlight = {
  isFallback: boolean
  lines: ThemedToken[][]
  rawTail: string
}

type StreamingCodeHighlighterOptions = {
  createHighlighter?: () => Promise<HighlighterCore>
  onTokens?: (highlight: StreamingCodeHighlight) => void
  themes?: CodeHighlightThemes
}

type StreamingCodeHighlighter = {
  update(input: StreamingCodeHighlightInput): Promise<StreamingCodeHighlight>
  reset(): Promise<void>
  dispose(): Promise<void>
}

class StreamingCodeHighlighterSession implements StreamingCodeHighlighter {
  private readonly createHighlighter: () => Promise<HighlighterCore>
  private readonly onTokens: ((highlight: StreamingCodeHighlight) => void) | undefined
  private readonly ownsHighlighter: boolean
  private readonly themes: CodeHighlightThemes
  private generation = 0
  private operation = Promise.resolve()
  private disposed = false
  private session: HighlightSession | null = null

  constructor({
    createHighlighter: createHighlighterOption,
    onTokens,
    themes = DEFAULT_THEMES
  }: StreamingCodeHighlighterOptions) {
    this.ownsHighlighter = Boolean(createHighlighterOption)
    this.createHighlighter = createHighlighterOption ?? (() => getPooledHighlighter(themes))
    this.onTokens = onTokens
    this.themes = themes
  }

  update(input: StreamingCodeHighlightInput): Promise<StreamingCodeHighlight> {
    return this.enqueue(() => this.updateSession(input))
  }

  reset(): Promise<void> {
    return this.interruptSession()
  }

  dispose(): Promise<void> {
    this.disposed = true
    return this.interruptSession()
  }

  private enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.operation.then(operation)
    this.operation = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private interruptSession(): Promise<void> {
    const reset = this.resetSession()
    this.operation = this.operation.then(
      (): Promise<void> => reset,
      (): Promise<void> => reset
    )
    return reset
  }

  private async updateSession(input: StreamingCodeHighlightInput): Promise<StreamingCodeHighlight> {
    if (this.disposed || !input.language) return this.rawFallback(input.code)

    const { stable, tail } = splitStableCode(input.code, input.isStreaming)
    const current = this.session

    if (
      current &&
      (current.language !== input.language ||
        !isAppendOnly(current.stableCode, stable) ||
        (current.closed && current.stableCode !== stable))
    ) {
      await this.resetSession()
    }

    if (!stable) {
      return { isFallback: false, lines: [], rawTail: tail }
    }

    if (!input.isStreaming && !this.session) {
      return this.highlightStatic(stable, input.language, tail)
    }

    try {
      const session = this.session ?? (await this.startSession(input.language))
      if (!this.isCurrentSession(session)) return this.rawFallback(input.code)

      const suffix = stable.slice(session.stableCode.length)
      session.rawTail = tail

      if (suffix) {
        const published = session.published
        await session.writer.write(suffix)
        session.stableCode = stable
        if (input.isStreaming) {
          await this.waitForPublication(session, published)
        }
      }

      if (!this.isCurrentSession(session)) return this.rawFallback(input.code)

      if (!input.isStreaming && !session.closed) {
        await session.writer.close()
        session.closed = true
        await session.readerTask
        if (session.publicationCancel) {
          session.publicationCancel()
          session.publicationCancel = null
          session.publicationScheduled = false
        }
      }

      if (session.failure) return this.failSession(input.code)

      const lines = getTokenLines(session)
      if (!input.isStreaming && !this.ownsHighlighter && lines.length > 0) {
        setCachedStaticTokens(stable, input.language, this.themes, lines)
      }

      return {
        isFallback: false,
        lines,
        rawTail: tail
      }
    } catch {
      return this.failSession(input.code)
    }
  }

  private async highlightStatic(
    code: string,
    language: string,
    rawTail: string
  ): Promise<StreamingCodeHighlight> {
    const generation = ++this.generation
    try {
      const highlighter = await this.createHighlighter()
      try {
        await ensureLanguageLoaded(highlighter, language)
        if (this.disposed || generation !== this.generation) {
          return this.rawFallback(code)
        }
        const lines = this.ownsHighlighter
          ? compactAndCoalesceLines(
              highlighter.codeToTokens(code, { lang: language, themes: this.themes }).tokens
            )
          : tokenizeCode(highlighter, code, language, this.themes)
        const result: StreamingCodeHighlight = {
          isFallback: false,
          lines,
          rawTail
        }
        this.onTokens?.(result)
        return result
      } finally {
        if (this.ownsHighlighter) highlighter.dispose()
      }
    } catch {
      return this.rawFallback(code)
    }
  }

  private async startSession(language: string): Promise<HighlightSession> {
    const generation = ++this.generation
    const highlighter = await this.createHighlighter()

    try {
      await ensureLanguageLoaded(highlighter, language)

      if (this.disposed || generation !== this.generation) {
        throw new Error('Streaming highlighter session was invalidated')
      }

      const input = new TransformStream<string, string>()
      const output = input.readable.pipeThrough(
        new CodeToTokenTransformStream({
          allowRecalls: true,
          highlighter,
          lang: language,
          themes: this.themes
        })
      )
      const reader = output.getReader()
      const session: HighlightSession = {
        closed: false,
        failure: null,
        generation,
        highlighter,
        language,
        lineBreaksBeforeToken: [],
        lineCache: {
          dirtyTokenIndex: null,
          lines: [[]],
          revision: 0,
          snapshotRevision: 0
        },
        publicationCancel: null,
        publicationScheduled: false,
        published: 0,
        publishWaiters: [],
        reader,
        readerTask: Promise.resolve(),
        rawTail: '',
        stableCode: '',
        tokens: [],
        writer: input.writable.getWriter()
      }

      session.readerTask = this.consumeTokens(session)
      this.session = session
      return session
    } catch (error) {
      if (this.ownsHighlighter) highlighter.dispose()
      throw error
    }
  }

  private async consumeTokens(session: HighlightSession): Promise<void> {
    try {
      while (true) {
        const { done, value } = await session.reader.read()
        if (done || session.generation !== this.generation) return
        applyStreamingToken(session, value)
        this.schedulePublication(session)
      }
    } catch (error) {
      if (session.generation === this.generation) {
        session.failure = error
        this.resolvePublicationWaiters(session)
      }
    }
  }

  private schedulePublication(session: HighlightSession): void {
    if (
      session.generation !== this.generation ||
      this.session !== session ||
      session.publicationScheduled
    ) {
      return
    }

    session.publicationScheduled = true
    const flush = (): void => {
      session.publicationCancel = null
      session.publicationScheduled = false
      this.publish(session)
    }

    const frame = window.requestAnimationFrame(flush)
    session.publicationCancel = (): void => window.cancelAnimationFrame(frame)
  }

  private publish(session: HighlightSession): void {
    if (session.generation !== this.generation || this.session !== session) return

    session.published += 1
    this.onTokens?.({
      isFallback: false,
      lines: getTokenLines(session),
      rawTail: session.rawTail
    })
    this.resolvePublicationWaiters(session)
  }

  private async waitForPublication(session: HighlightSession, published: number): Promise<void> {
    if (session.published > published || session.failure) return

    await new Promise<void>((resolve) => {
      session.publishWaiters.push(resolve)
    })
  }

  private resolvePublicationWaiters(session: HighlightSession): void {
    for (const resolve of session.publishWaiters.splice(0)) resolve()
  }

  private isCurrentSession(session: HighlightSession): boolean {
    return !this.disposed && session.generation === this.generation && this.session === session
  }

  private async resetSession(): Promise<void> {
    this.generation += 1
    const session = this.session
    this.session = null
    if (!session) return

    session.publicationCancel?.()
    session.publicationCancel = null
    session.publicationScheduled = false
    this.resolvePublicationWaiters(session)
    await Promise.allSettled([session.writer.abort(), session.reader.cancel()])
    session.writer.releaseLock()
    session.reader.releaseLock()
    await session.readerTask
    if (this.ownsHighlighter) session.highlighter.dispose()
    this.resolvePublicationWaiters(session)
  }

  private async failSession(code: string): Promise<StreamingCodeHighlight> {
    await this.resetSession()
    return this.rawFallback(code)
  }

  private rawFallback(code: string): StreamingCodeHighlight {
    return { isFallback: true, lines: [], rawTail: code }
  }
}

function createStreamingCodeHighlighter(
  options: StreamingCodeHighlighterOptions = {}
): StreamingCodeHighlighter {
  return new StreamingCodeHighlighterSession(options)
}

export {
  type CodeHighlightThemes,
  cacheStaticTokens,
  createStreamingCodeHighlighter,
  getCachedStaticTokens,
  highlightCodeStatic,
  highlightCodeSync,
  type StreamingCodeHighlight,
  type StreamingCodeHighlighter,
  type StreamingCodeHighlighterOptions,
  type StreamingCodeHighlightInput,
  splitStableCode
}
