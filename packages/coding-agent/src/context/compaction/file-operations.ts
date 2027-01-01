import type { ChatProviderToolCallPart, ChatProviderToolResultPart } from '@mico/ai-providers'
import { parseFilePathArgument } from '../../workspace/fs/tracked-path'

export interface SerializedFileOperations {
  readFiles: string[]
  modifiedFiles: string[]
}

export function serializeFileOperations(
  read: ReadonlySet<string>,
  modified: ReadonlySet<string>
): SerializedFileOperations {
  return {
    readFiles: [...read].filter((path) => !modified.has(path)).sort(),
    modifiedFiles: [...modified].sort()
  }
}

/** Defer promotion until every failure is known, including failures later in the same batch. */
export class FileOperationCollector {
  private readonly calls: { id: string; path: string; read: boolean }[] = []
  private readonly failed = new Set<string>()

  recordCall(call: ChatProviderToolCallPart, target?: { readonly filePath?: string }): void {
    const { toolName, toolCallId } = call
    if (toolName !== 'Read' && toolName !== 'Write' && toolName !== 'Edit') return
    // Branch history preserves literal paths. Compaction already parsed a trimmed target.
    const path = target ? target.filePath : parseFilePathArgument(call.argumentsJson)
    if (path) this.calls.push({ id: toolCallId, path, read: toolName === 'Read' })
  }

  recordResult(result: ChatProviderToolResultPart): void {
    if (result.isError) this.failed.add(result.toolCallId)
  }

  finish(...prior: (SerializedFileOperations | undefined)[]): SerializedFileOperations {
    const read = new Set<string>()
    const modified = new Set<string>()
    for (const ops of prior) {
      if (!ops) continue
      for (const path of ops.readFiles) if (path) read.add(path)
      for (const path of ops.modifiedFiles) if (path) modified.add(path)
    }
    for (const call of this.calls) {
      if (this.failed.has(call.id)) continue
      if (call.read) read.add(call.path)
      else modified.add(call.path)
    }
    return serializeFileOperations(read, modified)
  }
}
