class OutputTokenLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OutputTokenLimitError'
  }
}

type StepLimitKind = 'steps' | 'time'

class StepLimitError extends Error {
  readonly limit: StepLimitKind

  constructor(message: string, limit: StepLimitKind = 'steps') {
    super(message)
    this.name = 'StepLimitError'
    this.limit = limit
  }
}

class ToolLoopError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolLoopError'
  }
}

/** The model response cannot be accepted as bounded, tool-free text. */
type TextGenerationRejection =
  'stream-limit' | 'output-limit' | 'tools' | 'finish' | 'incomplete' | 'empty'

class TextGenerationRejected extends Error {
  constructor(
    message: string,
    readonly reason: TextGenerationRejection
  ) {
    super(message)
    this.name = 'TextGenerationRejected'
  }
}

export type { StepLimitKind, TextGenerationRejection }
export { OutputTokenLimitError, StepLimitError, TextGenerationRejected, ToolLoopError }
