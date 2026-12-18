import { SessionTree } from '../session/session-tree'
import { createHarnessRuntime } from './controller'
import type { MinimalHarness, MinimalHarnessOptions } from './types'

/** Level-2 minimal coding harness with zero ambient disk discovery and Pi's 4-tool default substrate. */
function createMinimalHarness(options: MinimalHarnessOptions): MinimalHarness {
  const tree = new SessionTree({ cwd: options.cwd, id: options.sessionId })
  const runtime = createHarnessRuntime({
    options,
    tree,
    projectGuidance: options.projectGuidance
  })
  return runtime.harness
}

export { createMinimalHarness }
