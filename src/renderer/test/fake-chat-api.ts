import type { TurnStreamEvent } from '@mico/coding-agent/contracts'
import type { ChatAPI } from '@shared/ipc/contracts'
import { vi } from 'vitest'

/** Contract-typed in-memory `ChatAPI` fake shared across chat transport and hook tests. */
export class FakeChatAPI implements ChatAPI {
  readonly steerTurn = vi.fn<ChatAPI['steerTurn']>()
  readonly listSteering = vi.fn<ChatAPI['listSteering']>()
  readonly getSkillCatalog = vi
    .fn<ChatAPI['getSkillCatalog']>()
    .mockResolvedValue({ skills: [], diagnostics: [] })
  readonly respondToPermission = vi
    .fn<ChatAPI['respondToPermission']>()
    .mockResolvedValue(undefined)
  getCapabilities: ChatAPI['getCapabilities'] = vi
    .fn<ChatAPI['getCapabilities']>()
    .mockResolvedValue(null)

  readonly abortedRequestIds: string[] = []
  readonly startedRequests: Parameters<ChatAPI['startTurn']>[0][] = []
  readonly listeners = new Set<Parameters<ChatAPI['onTurnEvent']>[0]>()
  unsubscribeCount = 0

  async abortTurn(requestId: string): Promise<void> {
    this.abortedRequestIds.push(requestId)
  }

  onTurnEvent(listener: Parameters<ChatAPI['onTurnEvent']>[0]): () => void {
    this.listeners.add(listener)
    return () => {
      this.unsubscribeCount += 1
      this.listeners.delete(listener)
    }
  }

  async startTurn(request: Parameters<ChatAPI['startTurn']>[0]): Promise<void> {
    this.startedRequests.push(request)
  }

  emit(event: TurnStreamEvent): void {
    for (const listener of this.listeners) listener(event)
  }
}
