import { isMainThread, MessagePort, parentPort, workerData } from 'node:worker_threads'

import { createWakeupLatch } from '../contracts/controls'
import { extractErrorMessage } from '../contracts/limits'
import {
  loadQuickJsModule,
  type RealmRpcSettlement,
  runQuickJsRealm
} from '../runtime/realm-runner'

import {
  type CodeModeConsoleLineEntry,
  describeInterruptReason,
  type HostToWorkerPortMessage,
  HostToWorkerPortMessageSchema,
  INTERRUPT_CONSOLE_LIMIT,
  INTERRUPT_MEMORY_LIMIT,
  isPooledWorkerInitData,
  type LeaseStartMessage,
  type LeaseStartPayload,
  LeaseStartPayloadSchema,
  readWorkerInterrupt,
  signalWorkerInterrupt,
  type WorkerToHostMessage
} from './protocol'

const CONSOLE_BATCH_MAX_BYTES = 4 * 1024
const CONSOLE_BATCH_MAX_LINES = 64

function postToHost(port: MessagePort, message: WorkerToHostMessage): void {
  try {
    port.postMessage(message)
  } catch {
    // Port may already be closed during host teardown.
  }
}

async function executeLeaseInWorker(
  parent: MessagePort,
  rpcPort: MessagePort,
  controlBuffer: SharedArrayBuffer,
  payload: LeaseStartPayload
): Promise<void> {
  const ctrl = new Int32Array(controlBuffer)
  const wakeup = createWakeupLatch()
  const activeSettlements = new Map<number, (settlement: RealmRpcSettlement) => void>()

  const pendingConsoleEntries: CodeModeConsoleLineEntry[] = []
  let pendingConsoleBytes = 0
  let consoleIpcSuppressed = false

  const flushConsoleBatch = (): void => {
    if (pendingConsoleEntries.length === 0) return
    const entries = pendingConsoleEntries.splice(0)
    pendingConsoleBytes = 0
    postToHost(rpcPort, { type: 'console', entries })
  }

  const enqueueConsoleLine = (stream: 'stdout' | 'stderr', line: string): void => {
    pendingConsoleEntries.push({ stream, line })
    pendingConsoleBytes += Buffer.byteLength(line, 'utf8')
    if (
      pendingConsoleBytes >= CONSOLE_BATCH_MAX_BYTES ||
      pendingConsoleEntries.length >= CONSOLE_BATCH_MAX_LINES
    ) {
      flushConsoleBatch()
    }
  }

  rpcPort.on('message', (raw: HostToWorkerPortMessage) => {
    const parsed = HostToWorkerPortMessageSchema.safeParse(raw)
    if (!parsed.success) return
    const msg = parsed.data
    if (msg.type === 'interrupt') {
      // The host already latched the reason in shared memory. Wake an idle RPC wait.
      wakeup.notify()
      return
    }
    const settle = activeSettlements.get(msg.callId)
    if (settle === undefined) return
    activeSettlements.delete(msg.callId)
    if (msg.type === 'rpc_resolve_json') {
      settle({ ok: true, kind: 'json', valueJson: msg.valueJson })
      return
    }
    settle({ ok: false, error: msg.error })
  })

  let clean = false
  try {
    const result = await runQuickJsRealm({
      code: payload.code,
      manifest: payload.manifest,
      limits: payload.limits,
      deterministic: payload.deterministic ?? payload.limits.deterministic,
      fingerprint: payload.fingerprint,
      startedAt: Date.now(),
      wakeup,
      readExternalInterrupt: () => readWorkerInterrupt(ctrl),
      describeExternalInterrupt: (code) => describeInterruptReason(code, payload.limits),
      onMemoryLimitExceeded: () => {
        signalWorkerInterrupt(ctrl, INTERRUPT_MEMORY_LIMIT)
      },
      onFatalConsoleLimit: () => {
        signalWorkerInterrupt(ctrl, INTERRUPT_CONSOLE_LIMIT)
      },
      onConsoleLine: (stream, line, truncatedAfter) => {
        // Once console output reaches maxConsoleBytes, keep accounting toward
        // maxFatalConsoleBytes locally without flooding host IPC in the dead zone.
        if (consoleIpcSuppressed) return
        enqueueConsoleLine(stream, line)
        if (truncatedAfter) {
          consoleIpcSuppressed = true
        }
      },
      onBeforeRpcDispatch: flushConsoleBatch,
      onBeforeIdleWait: flushConsoleBatch,
      onBeforeResult: flushConsoleBatch,
      dispatchRpc: (rpcId, request, settle) => {
        activeSettlements.set(rpcId, settle)
        postToHost(rpcPort, { type: 'rpc_call', callId: rpcId, request })
      }
    })
    // Keep the lease port alive until the host consumes the result and closes its end.
    postToHost(rpcPort, { type: 'result', leaseId: payload.leaseId, result })
    clean = true
  } catch (error) {
    flushConsoleBatch()
    postToHost(rpcPort, {
      type: 'fatal',
      leaseId: payload.leaseId,
      error: extractErrorMessage(error, 'QuickJS worker execution crashed.')
    })
    clean = false
  } finally {
    activeSettlements.clear()
    rpcPort.removeAllListeners('message')
    rpcPort.unref()
    postToHost(parent, { type: 'lease_settled', leaseId: payload.leaseId, clean })
  }
}

function handleLeaseStart(parent: MessagePort, raw: LeaseStartMessage): void {
  if (raw === null || raw === undefined) return
  if (Object.prototype.toString.call(raw) !== '[object Object]') return
  const controlBuffer = Object.getOwnPropertyDescriptor(raw, 'controlBuffer')?.value
  const rpcPort = Object.getOwnPropertyDescriptor(raw, 'port')?.value
  if (!(controlBuffer instanceof SharedArrayBuffer) || !(rpcPort instanceof MessagePort)) {
    return
  }

  const parsed = LeaseStartPayloadSchema.safeParse(raw)
  if (!parsed.success) {
    const rawLeaseId = Object.getOwnPropertyDescriptor(raw, 'leaseId')?.value
    const leaseId =
      Object.prototype.toString.call(rawLeaseId) === '[object String]' ? String(rawLeaseId) : ''
    if (leaseId.length > 0) {
      postToHost(rpcPort, {
        type: 'fatal',
        leaseId,
        error: 'Invalid Code Mode worker lease payload.'
      })
      postToHost(parent, { type: 'lease_settled', leaseId, clean: false })
    }
    rpcPort.unref()
    return
  }

  void executeLeaseInWorker(parent, rpcPort, controlBuffer, parsed.data)
}

async function startCodeModeWorker(): Promise<void> {
  if (parentPort === null || !isPooledWorkerInitData(workerData)) return
  const parent = parentPort
  await loadQuickJsModule()
  parent.on('message', (raw: LeaseStartMessage) => {
    handleLeaseStart(parent, raw)
  })
  postToHost(parent, { type: 'ready' })
}

if (!isMainThread) {
  void startCodeModeWorker()
}
