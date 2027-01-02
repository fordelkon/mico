import { rememberDenials } from '../../../governance/authorization'
import { defaultShellAnalyzer } from '../../../governance/shell'
import { registerTool } from '../../contract/contract'
import { createEditTool } from '../../filesystem/edit-tool'
import { FileContentTracker } from '../../filesystem/file-content-tracker'
import { createReadTool } from '../../filesystem/read-tool'
import { createGlobTool, createGrepTool } from '../../filesystem/search-tool'
import { createWriteTool } from '../../filesystem/write-tool'
import { createLocalBashOperations } from '../../operations/bash'
import type { WorkspaceOperations } from '../../operations/types'
import { createBashTool } from '../../shell/bash-tool'
import { ToolRegistry, type ToolRegistryOptions } from '../registry'

type TestWorkspaceRegistryOptions = ToolRegistryOptions & {
  operations?: WorkspaceOperations
}

/**
 * Builds a minimal `ToolRegistry` wired with the six core kernel workspace tools
 * (`Read`, `Glob`, `Grep`, `Edit`, `Write`, `Bash`) and governance denial caching,
 * without pulling in higher-layer runtime or sibling plugin fixtures.
 */
function createTestWorkspaceRegistry(
  cwd: string,
  options: TestWorkspaceRegistryOptions = {}
): ToolRegistry {
  const { operations, ...rest } = options
  const registryOptions: ToolRegistryOptions = { ...rest }
  const wrappedApproval = rememberDenials(options.requestApproval)
  if (wrappedApproval !== undefined) registryOptions.requestApproval = wrappedApproval
  if (options.requestApproval !== undefined) {
    registryOptions.childBaseRequestApproval = options.requestApproval
  }
  const effectiveActiveSandbox = options.activeSandbox ?? options.sandboxPosture?.engine
  if (effectiveActiveSandbox !== undefined) {
    registryOptions.activeSandbox = effectiveActiveSandbox
  }

  const contentTracker = new FileContentTracker()
  const readTool = registerTool(createReadTool({ operations: operations?.read, contentTracker }))
  const searchToolOptions = {
    operations: operations?.search,
    protectSensitiveReads: options.protectSensitiveReads,
    deniedReadPaths: options.deniedReadPaths
  }
  const globTool = registerTool(createGlobTool(searchToolOptions))
  const grepTool = registerTool(createGrepTool(searchToolOptions))
  const editTool = registerTool(createEditTool({ operations: operations?.edit, contentTracker }))
  const writeTool = registerTool(createWriteTool({ operations: operations?.write, contentTracker }))
  const bashOperations =
    operations?.bash ??
    (options.sandboxPosture !== undefined
      ? createLocalBashOperations({
          sandbox: options.sandboxPosture.engine,
          unavailableBackend: options.sandboxPosture.unavailableBackend,
          sandboxMode: options.sandboxPosture.mode,
          networkPolicy: options.sandboxPosture.networkPolicy,
          allowlistDomains: options.sandboxPosture.allowlistDomains,
          failClosed: options.sandboxPosture.failClosed,
          deniedReadPaths: options.deniedReadPaths,
          inWorktree: options.sandboxPosture.inWorktree
        })
      : createLocalBashOperations())
  const bashTool = registerTool(
    createBashTool({
      operations: bashOperations,
      analyzer: defaultShellAnalyzer
    })
  )

  return new ToolRegistry(
    cwd,
    [readTool, globTool, grepTool, editTool, writeTool, bashTool],
    registryOptions
  )
}

export { createTestWorkspaceRegistry, type TestWorkspaceRegistryOptions }
