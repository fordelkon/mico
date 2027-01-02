import type { ProviderStreamPart } from '@mico/ai-providers'
import { ProviderError } from '@mico/ai-providers'

/** Assign the same step-local ID to a call's preview, journal entry, execution and replay. */
class StepToolCallIds {
  readonly originals: Record<string, string> = {}
  private readonly used = new Set<string>()
  private readonly open = new Map<string, { id: string; name: string }>()
  private serial = 0

  constructor(private readonly step: number) {}

  normalize(chunk: ProviderStreamPart): ProviderStreamPart | undefined {
    if (chunk.type === 'tool-input-delta') {
      // Some adapters suppress a second start for a reused ID. Drop unowned
      // previews. Dispatch uses the complete arguments on the terminal chunk.
      const active = this.open.get(chunk.toolCallId)
      if (!active) return undefined
      return active.id === chunk.toolCallId ? chunk : { ...chunk, toolCallId: active.id }
    }
    if (
      chunk.type !== 'tool-input-start' &&
      chunk.type !== 'tool-input-available' &&
      chunk.type !== 'tool-input-error'
    )
      return chunk

    const raw = chunk.toolCallId
    const active = this.open.get(raw)
    if (active && (chunk.type === 'tool-input-start' || active.name !== chunk.toolName)) {
      // Overlapping streams with the same ID have no unambiguous owner.
      throw new ProviderError('provider')
    }
    let id = active?.id ?? raw
    if (!active) {
      while (this.used.has(id)) id = `call_mico_${this.step}_${++this.serial}`
      this.used.add(id)
      if (id !== raw) this.originals[id] = raw
    }
    if (chunk.type === 'tool-input-start') this.open.set(raw, { id, name: chunk.toolName })
    else this.open.delete(raw)
    return id === raw ? chunk : { ...chunk, toolCallId: id }
  }
}

export { StepToolCallIds }
