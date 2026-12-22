import { type MemoryRememberInput, unsafeKnowledgeReason } from '@mico/coding-agent'

function assertSafeMemoryWrite(
  input: Pick<MemoryRememberInput, 'key' | 'summary' | 'content'>
): void {
  const reason = unsafeKnowledgeReason([input.key, input.summary, input.content])
  if (reason) throw new Error(`Memory write blocked: ${reason}`)
}

export { assertSafeMemoryWrite }
