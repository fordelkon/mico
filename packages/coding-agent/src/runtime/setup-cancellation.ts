/** Stop waiting on setup that lacks cancellation support. Journal writes, tool
 * execution and compaction must instead run through settlement. */
export async function waitForSetup<T>(signal: AbortSignal, pending: Promise<T>): Promise<T> {
  const cancelled = Promise.withResolvers<never>()
  const abort = (): void => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await Promise.race([pending, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
