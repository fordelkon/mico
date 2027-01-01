import type { ChatProviderMessage } from '@mico/ai-providers'
import type { SubagentProfile } from '@mico/protocol'
import type { SubagentWorkerHistorySnapshot } from '../../../ports/subagent-run-store'

type WorkerHistorySource = Omit<
  SubagentWorkerHistorySnapshot,
  'messages' | 'role' | 'updatedAt'
> & {
  readonly profile: SubagentProfile
}

/** Creation, checkpoints and settlement must preserve the same resume inputs. */
function snapshotWorkerHistory(
  worker: WorkerHistorySource,
  messages: readonly ChatProviderMessage[],
  updatedAt: number
): SubagentWorkerHistorySnapshot {
  return {
    runId: worker.runId,
    role: worker.profile.id,
    outputFormat: worker.outputFormat,
    effectiveContextMode: worker.effectiveContextMode,
    forkPrefix: structuredClone([...worker.forkPrefix]),
    forkTools: worker.forkTools,
    forkSessionId: worker.forkSessionId,
    forkInputBudgetTokens: worker.forkInputBudgetTokens,
    ownedPaths: worker.ownedPaths?.slice(),
    verifyCommand: worker.verifyCommand,
    messages: structuredClone([...messages]),
    updatedAt
  }
}

export { snapshotWorkerHistory }
