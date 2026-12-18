import type { JsonObject } from '@mico/ai-providers'

export function fileMutationResult(
  path: string,
  output: string,
  details: JsonObject,
  syntaxError: string | null
) {
  if (!syntaxError) return { output, details }
  return {
    output: `${output}\n\n[Syntax error detected in ${path}]\n${syntaxError}`,
    details: { ...details, syntaxError }
  }
}
