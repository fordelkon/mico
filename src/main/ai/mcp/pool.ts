import type { McpProtocolMode, McpServer } from '@shared/ipc/schemas/mcp'
import { type ResolvedMcpSecrets, serverTargetKey } from './catalog'
import { Connection } from './connection'
import {
  clampMcpTimeoutMs,
  isReconnectablePreCallError,
  McpFailure,
  normalizeMcpError
} from './errors'

const MCP_POOL_IDLE_TTL_MS = 5 * 60_000
const MCP_CLOSE_TIMEOUT_MS = 5_000

export type PooledSession = {
  revision: string
  target: string
  connection: Connection
  controller: AbortController
  idleTimer?: NodeJS.Timeout
  queue: Promise<void>
  verifiedCatalog?: {
    catalogId: string
    name: string
    version: string
    verifiedAt: number
    matchingTools: ReadonlySet<string>
  }
}

export type McpConnectionStatus = 'idle' | 'opening' | 'changed' | 'active'

export interface McpConnectionPoolOptions {
  shutdownSignal: AbortSignal
  resolveProtocolMode: (
    serverId: string,
    revision: string,
    savedMode?: McpProtocolMode
  ) => McpProtocolMode | undefined
  recordProtocolMode: (
    serverId: string,
    revision: string,
    mode: McpProtocolMode | undefined
  ) => void
  resolveServerSecrets: (server: McpServer) => ResolvedMcpSecrets
}

export interface PooledCallOperations<T> {
  prepare: (
    connection: Connection,
    operationSignal: AbortSignal,
    session: PooledSession
  ) => Promise<void>
  dispatch: (connection: Connection, operationSignal: AbortSignal) => Promise<T>
}

function waitForQueue(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new McpFailure('MCP operation cancelled.'))
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new McpFailure('MCP operation cancelled.'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void previous.then(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    })
  })
}

export class McpConnectionPool {
  readonly #pool = new Map<string, PooledSession>()
  readonly #closing = new Set<Promise<void>>()
  readonly #options: McpConnectionPoolOptions

  constructor(options: McpConnectionPoolOptions) {
    this.#options = options
  }

  getConnectionStatus(
    serverId: string,
    revision: string
  ): { status: McpConnectionStatus; protocolMode?: McpProtocolMode } {
    const pooled = this.#pool.get(serverId)
    const connection = pooled?.revision === revision ? pooled.connection : undefined
    const status: McpConnectionStatus =
      !connection || connection.isClosed
        ? 'idle'
        : !connection.isOpened
          ? 'opening'
          : connection.catalogDirty
            ? 'changed'
            : 'active'
    return connection?.protocolMode !== undefined
      ? { status, protocolMode: connection.protocolMode }
      : { status }
  }

  evict(serverId: string): Promise<void> {
    const entry = this.#pool.get(serverId)
    if (!entry) return Promise.resolve()
    this.#pool.delete(serverId)
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    entry.controller.abort()
    const closing = entry.connection.close().catch(() => undefined)
    this.#closing.add(closing)
    void closing.finally(() => {
      this.#closing.delete(closing)
    })
    return closing
  }

  #touch(serverId: string, entry: PooledSession): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    const timer = setTimeout(() => {
      if (this.#pool.get(serverId) === entry) void this.evict(serverId)
    }, MCP_POOL_IDLE_TTL_MS)
    timer.unref()
    entry.idleTimer = timer
  }

  async withConnection<T>(
    server: McpServer,
    revision: string,
    savedProtocolMode: McpProtocolMode | undefined,
    timeoutMs: number,
    callerSignal: AbortSignal,
    assertCurrent: () => void,
    operations: PooledCallOperations<T>
  ): Promise<T> {
    const serverTarget = serverTargetKey(server)
    const combinedCaller = AbortSignal.any([callerSignal, this.#options.shutdownSignal])
    const effectiveTimeoutMs = clampMcpTimeoutMs(timeoutMs)
    let retried = false

    while (true) {
      assertCurrent()
      if (combinedCaller.aborted) {
        throw new McpFailure('MCP operation cancelled.')
      }

      let entry = this.#pool.get(server.id)
      if (
        entry &&
        (entry.revision !== revision || entry.target !== serverTarget || entry.connection.isClosed)
      ) {
        void this.evict(server.id)
        entry = undefined
      }
      if (!entry) {
        const controller = new AbortController()
        const poolSignal = AbortSignal.any([this.#options.shutdownSignal, controller.signal])
        const initialProtocolMode = this.#options.resolveProtocolMode(
          server.id,
          revision,
          savedProtocolMode
        )
        const resolvedSecrets = this.#options.resolveServerSecrets(server)
        const created: PooledSession = {
          revision,
          target: serverTarget,
          connection: new Connection(server, poolSignal, {
            initialProtocolMode,
            extraHeaders: resolvedSecrets.extraHeaders,
            extraEnv: resolvedSecrets.extraEnv,
            secretValues: resolvedSecrets.secretValues,
            onClose: () => {
              if (this.#pool.get(server.id) === created) void this.evict(server.id)
            }
          }),
          controller,
          queue: Promise.resolve()
        }
        entry = created
        this.#pool.set(server.id, entry)
      }

      const activeEntry = entry
      const previous = activeEntry.queue
      let releaseSelf!: () => void
      const selfDone = new Promise<void>((resolve) => {
        releaseSelf = resolve
      })
      // Chain after `previous` so cancelling a queued caller never lets a later
      // caller race with an operation still holding the single-flight transport.
      activeEntry.queue = previous.then(() => selfDone)

      try {
        await waitForQueue(previous, combinedCaller)
        assertCurrent()
        if (combinedCaller.aborted) {
          throw new McpFailure('MCP operation cancelled.')
        }
        // Re-check pool ownership after waiting: if an earlier error or idle sweep
        // evicted this entry, loop to attach to the current pool slot rather than
        // resurrecting a stale session or racing with a replacement entry.
        if (this.#pool.get(server.id) !== activeEntry || activeEntry.connection.isClosed) {
          continue
        }

        const deadline = AbortSignal.timeout(effectiveTimeoutMs)
        const operationSignal = AbortSignal.any([combinedCaller, deadline])
        const wasWarm = activeEntry.connection.isOpened
        let dispatched = false
        try {
          this.#touch(server.id, activeEntry)
          await operations.prepare(activeEntry.connection, operationSignal, activeEntry)
          this.#options.recordProtocolMode(server.id, revision, activeEntry.connection.protocolMode)
          assertCurrent()
          dispatched = true
          const result = await operations.dispatch(activeEntry.connection, operationSignal)
          this.#touch(server.id, activeEntry)
          return result
        } catch (error) {
          const cause = error instanceof Error ? error : null
          const normalized = normalizeMcpError(cause, combinedCaller, deadline)
          // Preserve warm sessions across tool-reported application errors; evict on
          // transport, timeout, cancellation, or schema-drift failures.
          if (!normalized.isToolError) {
            if (this.#pool.get(server.id) === activeEntry) void this.evict(server.id)
          }
          // Allow at most one idempotent reconnect when a warm pooled transport
          // failed before side-effecting `tools/call` was dispatched.
          if (
            wasWarm &&
            !retried &&
            !dispatched &&
            isReconnectablePreCallError(cause, combinedCaller, deadline)
          ) {
            retried = true
            continue
          }
          throw normalized
        }
      } finally {
        releaseSelf()
      }
    }
  }

  async closeAll(): Promise<void> {
    const pending: Promise<void>[] = [...this.#closing]
    for (const serverId of this.#pool.keys()) {
      pending.push(this.evict(serverId))
    }
    if (!pending.length) return
    let timer: NodeJS.Timeout | undefined
    const bounded = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, MCP_CLOSE_TIMEOUT_MS)
      timer.unref()
    })
    try {
      await Promise.race([Promise.allSettled(pending), bounded])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
