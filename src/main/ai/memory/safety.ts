import { type MemoryRememberInput, unsafeKnowledgeReason } from '@mico/coding-agent'

function assertSafeMemoryWrite(
  input: Pick<
    MemoryRememberInput,
    'key' | 'summary' | 'content' | 'conditions' | 'exceptions' | 'sourceQuote'
  >
): void {
  const fields: string[] = [input.key, input.summary, input.content]
  if (input.conditions?.length) fields.push(...input.conditions)
  if (input.exceptions?.length) fields.push(...input.exceptions)
  if (input.sourceQuote) fields.push(input.sourceQuote)
  const reason = unsafeKnowledgeReason(fields)
  if (reason) throw new Error(`Memory write blocked: ${reason}`)
}

export { assertSafeMemoryWrite }
