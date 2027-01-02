import type {
  ChatProvider,
  ChatProviderConfiguration,
  ChatProviderDependencies
} from './contracts/provider'
import type { ProviderPerformanceMetrics } from './contracts/stream'
import { createChatProvider } from './create-provider'

type ProviderTestDependencies = Partial<ChatProviderDependencies> & {
  now?: () => number
  createProvider?: (
    configuration: ChatProviderConfiguration,
    dependencies: ChatProviderDependencies
  ) => ChatProvider
  signal?: AbortSignal
}

type ProviderTestResult = ProviderPerformanceMetrics & {
  durationMs: number
}

function getCurrentTime(): number {
  return performance.now()
}

function isGeneratedToken(chunk: { type: string }): boolean {
  return chunk.type === 'reasoning-delta' || chunk.type === 'text-delta'
}

async function testChatProvider(
  configuration: ChatProviderConfiguration,
  dependencies: ProviderTestDependencies = {}
): Promise<ProviderTestResult> {
  const {
    now = getCurrentTime,
    createProvider = createChatProvider,
    signal = new AbortController().signal,
    fetch: fetchImpl = fetch,
    createId = () => crypto.randomUUID()
  } = dependencies
  const startedAt = now()
  let firstTokenAt: number | undefined
  let reportedMetrics: ProviderPerformanceMetrics | undefined
  const provider = createProvider(configuration, { fetch: fetchImpl, createId })
  const stream = await provider.stream({
    collectPerformanceMetrics: true,
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'Reply with OK.' }] }],
    thinkingEffort: 'default',
    signal,
    onPerformanceMetrics: (metrics) => {
      reportedMetrics = { ...reportedMetrics, ...metrics }
    }
  })

  for await (const chunk of stream) {
    if (firstTokenAt === undefined && isGeneratedToken(chunk)) firstTokenAt = now()
  }

  const durationMs = Math.max(0, now() - startedAt)
  const rawTtft =
    reportedMetrics?.timeToFirstTokenMs ??
    (firstTokenAt === undefined ? undefined : Math.max(0, firstTokenAt - startedAt))
  const timeToFirstTokenMs =
    rawTtft !== undefined && Number.isFinite(rawTtft) && rawTtft >= 0 ? rawTtft : undefined
  const generationDurationMs =
    timeToFirstTokenMs === undefined ? undefined : Math.max(0, durationMs - timeToFirstTokenMs)
  const rawTps =
    reportedMetrics?.tokensPerSecond ??
    (reportedMetrics?.outputTokens && generationDurationMs && generationDurationMs > 0
      ? (reportedMetrics.outputTokens * 1_000) / generationDurationMs
      : undefined)
  const tokensPerSecond =
    rawTps !== undefined && Number.isFinite(rawTps) && rawTps >= 0 ? rawTps : undefined

  const result: ProviderTestResult = { durationMs }
  if (reportedMetrics?.outputTokens !== undefined)
    result.outputTokens = reportedMetrics.outputTokens
  if (timeToFirstTokenMs !== undefined) result.timeToFirstTokenMs = timeToFirstTokenMs
  if (tokensPerSecond !== undefined) result.tokensPerSecond = tokensPerSecond
  return result
}

export type { ProviderTestDependencies, ProviderTestResult }
export { testChatProvider }
