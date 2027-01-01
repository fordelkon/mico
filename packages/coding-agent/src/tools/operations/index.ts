export {
  buildEgressProxyEnv,
  createLocalBashOperations,
  resolveActiveBashSandbox,
  resolveSandboxPosture,
  type HardenedLocalBashOperationsOptions
} from './process/bash'
export {
  buildBwrapArgs,
  buildBwrapEgressEnv,
  buildBwrapInvocation,
  BWRAP_EGRESS_SOCKET_ENV_VAR,
  BWRAP_EGRESS_SOCKET_PATH,
  clearBwrapProtectedPathsCache,
  DEFAULT_MAX_BWRAP_ARGV_BYTES,
  DEFAULT_MAX_BWRAP_PROTECTED_PATHS,
  isBwrapAvailable,
  LINUX_BWRAP_EXEC,
  MAX_NESTED_SCAN_DEPTH,
  MAX_NESTED_SCAN_NODES,
  type BwrapInvocation,
  type HardenedBwrapArgsOptions
} from './sandbox/bwrap'
export { clearMacToolsCache, discoverMacTools, macToolPath } from './toolchains/macos'
export {
  isMxcAvailable,
  resolveMxcGitFilesystemPlan,
  runMxc,
  type MxcExecutionPolicy,
  type MxcGitFilesystemPlan
} from './sandbox/mxc'
export { clearMxcToolsCache, resolveMxcTools } from './toolchains/windows'
export {
  canonicalizePath,
  filterWorkspaceGitTargetsByDenied,
  isPathCoveredByDeniedTargets,
  isTier0ProtectedFileName,
  isValidTcpPort,
  resolveDefaultDeniedHostReadPaths,
  resolveDeniedReadTargets,
  resolveEffectiveNetworkPolicy,
  resolveWorkspaceGitTargets,
  type ResolveWorkspaceGitTargetsOptions,
  type WorkspaceGitTargets
} from './sandbox/paths'
export {
  buildSeatbeltProfile,
  clearSeatbeltProfileCache,
  isSeatbeltAvailable,
  MACOS_SANDBOX_EXEC,
  type HardenedSeatbeltProfileOptions
} from './sandbox/seatbelt'
export { clearToolCandidatesCache, toolCandidates } from './toolchains/candidates'
export { discoverLocalToolchains } from './toolchains/discovery'
export type { ActiveBashSandbox } from '../../ports/tool-contract'
export type {
  BashExecOptions,
  BashExecResult,
  BashOperations,
  BwrapArgsOptions,
  EgressProxyChildEnv,
  EgressProxyEndpoint,
  LocalBashOperationsOptions,
  LocalBashProcessSpawner,
  LocalBashSandboxMode,
  LocalBashSandboxOptions,
  SeatbeltProfileOptions,
  ShellConfig
} from './types'
