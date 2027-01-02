const TOOL_ERROR_KINDS = [
  'validation',
  'denied',
  'blocked',
  'aborted',
  'not_found',
  'execution'
] as const

type ToolErrorKind = (typeof TOOL_ERROR_KINDS)[number]

export type { ToolErrorKind }
export { TOOL_ERROR_KINDS }
