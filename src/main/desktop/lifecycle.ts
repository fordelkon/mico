interface AppWithQuitEvents {
  quit: () => void
  on(event: 'before-quit', listener: (event: CloseEvent) => void): void
}

/** Keeps native Quit behind the renderer drain while allowing the resumed Quit through. */
function registerAppQuitHandler({
  app,
  confirm,
  dispose,
  prepareToQuit
}: {
  app: AppWithQuitEvents
  confirm?: () => boolean
  dispose: () => void | Promise<void>
  prepareToQuit: () => Promise<void>
}): void {
  let isDraining = false
  let isReadyToQuit = false
  app.on('before-quit', (event) => {
    if (isReadyToQuit) return
    event.preventDefault()
    if (isDraining || (confirm && !confirm())) return
    isDraining = true
    void (async () => {
      try {
        await prepareToQuit()
      } catch (error) {
        console.error('Failed to drain provider drafts before quitting', error)
      }
      try {
        await dispose()
      } catch (error) {
        console.error('Failed to dispose application resources before quitting', error)
      } finally {
        isReadyToQuit = true
        app.quit()
      }
    })()
  })
}

type CloseEvent = {
  preventDefault: () => void
}

interface WindowWithLifecycleEvents {
  close: () => void
  hide: () => void
  isDestroyed: () => boolean
  webContents: {
    id: number
  }
  on(event: 'close', listener: (event: CloseEvent) => void): void
  on(event: 'closed', listener: () => void): void
}

function registerWindowClosingHandlers<TWindow extends WindowWithLifecycleEvents>({
  closingWindowIds,
  confirmClose,
  flushProviderDraft,
  shouldKeepWindowOpen,
  window
}: {
  closingWindowIds: Set<number>
  confirmClose?: () => boolean
  flushProviderDraft: (window: TWindow) => Promise<void>
  shouldKeepWindowOpen: () => boolean
  window: TWindow
}): void {
  const windowId = window.webContents.id
  let isClosing = false

  window.on('close', (event) => {
    if (closingWindowIds.has(windowId)) return
    event.preventDefault()
    if (shouldKeepWindowOpen()) {
      window.hide()
      return
    }
    if (isClosing) return
    if (confirmClose && !confirmClose()) return
    isClosing = true
    // A repeated native close must keep the renderer alive until its drain settles.
    void (async () => {
      try {
        await flushProviderDraft(window)
      } catch (error) {
        console.error('Failed to drain provider drafts before closing the window', error)
      }
      if (window.isDestroyed()) return
      closingWindowIds.add(windowId)
      window.close()
    })()
  })
  window.on('closed', () => closingWindowIds.delete(windowId))
}

const DEFAULT_DISPOSE_TIMEOUT_MS = 2_000

type StartupTask = {
  readonly name: string
  readonly run: () => Promise<void> | void
}

type StartupPhase = {
  readonly name: string
  readonly tasks: readonly StartupTask[]
}

type DisposableService = {
  readonly name: string
  readonly dispose: () => Promise<void> | void
}

type TeardownFailure = {
  readonly name: string
  readonly message: string
}

type TeardownSummary = {
  readonly timedOut: string[]
  readonly failed: TeardownFailure[]
}

/**
 * Executes startup phases strictly in sequence while running tasks within each
 * phase concurrently. Any failure aborts startup before subsequent phases run.
 */
async function runStartupPhases(phases: readonly StartupPhase[]): Promise<void> {
  for (const phase of phases) {
    if (phase.tasks.length === 0) continue
    await Promise.all(
      phase.tasks.map(async (task) => {
        await task.run()
      })
    )
  }
}

async function disposeSingleService(
  entry: DisposableService,
  timeoutMs: number
): Promise<'ok' | 'timeout' | { readonly error: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const runTask = async (): Promise<'ok' | { readonly error: string }> => {
    try {
      await entry.dispose()
      return 'ok'
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }
  const taskPromise = runTask()
  const timeoutPromise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  try {
    return await Promise.race([taskPromise, timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Runs service disposers in strict LIFO order, bounding each entry by
 * `perServiceTimeoutMs` so a hung or throwing teardown never starves
 * remaining services.
 */
async function disposeServicesLifo(
  entries: readonly DisposableService[],
  perServiceTimeoutMs = DEFAULT_DISPOSE_TIMEOUT_MS
): Promise<TeardownSummary> {
  const effectiveTimeoutMs = Math.max(0, perServiceTimeoutMs)
  const timedOut: string[] = []
  const failed: TeardownFailure[] = []

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    const outcome = await disposeSingleService(entry, effectiveTimeoutMs)
    if (outcome === 'timeout') {
      timedOut.push(entry.name)
    } else if (outcome !== 'ok') {
      failed.push({ name: entry.name, message: outcome.error })
    }
  }

  return { timedOut, failed }
}

/**
 * Tracks registered desktop services and tears them down once in reverse
 * registration order with per-service timeout isolation.
 */
class LifoDisposer {
  private readonly entries: DisposableService[] = []
  private disposed = false

  register(name: string, dispose: () => Promise<void> | void): void {
    if (this.disposed) {
      throw new Error(`Cannot register disposer "${name}" after disposal has started.`)
    }
    this.entries.push({ name, dispose })
  }

  async disposeAll(perServiceTimeoutMs = DEFAULT_DISPOSE_TIMEOUT_MS): Promise<TeardownSummary> {
    if (this.disposed) {
      return { timedOut: [], failed: [] }
    }
    this.disposed = true
    const snapshot = this.entries.splice(0)
    return disposeServicesLifo(snapshot, perServiceTimeoutMs)
  }
}

export type { DisposableService, StartupPhase, StartupTask, TeardownFailure, TeardownSummary }
export {
  DEFAULT_DISPOSE_TIMEOUT_MS,
  disposeServicesLifo,
  LifoDisposer,
  registerAppQuitHandler,
  registerWindowClosingHandlers,
  runStartupPhases
}
