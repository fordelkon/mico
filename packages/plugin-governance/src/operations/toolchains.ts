import { discoverMacTools } from './macos-tools'
import { resolveMxcTools } from './mxc-tools'
import { resolveDefaultDeniedHostReadPaths, resolveDeniedReadTargets } from './sandbox'
import type { LocalBashOperationsOptions } from '@mico/coding-agent/primitives'

/** Inventory only. Discovery grants no read access and never executes a candidate. */
export async function discoverLocalToolchains(
  options: Pick<LocalBashOperationsOptions, 'mxcToolRoots' | 'macToolBins' | 'deniedReadPaths'>
) {
  const denied = resolveDeniedReadTargets([
    ...resolveDefaultDeniedHostReadPaths(),
    ...(options.deniedReadPaths ?? [])
  ])
  if (process.platform === 'win32') {
    const tools = await resolveMxcTools(denied, process, options.mxcToolRoots, true)
    return tools.installations
  }
  if (process.platform === 'darwin') {
    return discoverMacTools(process.env, undefined, options.macToolBins, denied)
  }
  return []
}
