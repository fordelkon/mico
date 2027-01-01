import type { JsonObject } from '@mico/ai-providers'

export function fileMutationResult(
  path: string,
  output: string,
  metadata: JsonObject,
  syntaxError: string | null
) {
  const details: JsonObject = { path, subject: { path }, ...metadata }
  const structuredContent: JsonObject = { path, ...metadata }
  if (syntaxError !== null) structuredContent.syntaxError = syntaxError
  if (syntaxError) {
    output += `\n\n[Syntax error detected in ${path}]\n${syntaxError}`
    details.syntaxError = syntaxError
  }
  return { output, details, structuredContent }
}
