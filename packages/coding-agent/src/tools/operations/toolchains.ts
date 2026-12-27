import { discoverMacTools } from './macos-tools'
import { contains, resolveMxcTools } from './mxc-tools'
import { resolveDefaultDeniedHostReadPaths, resolveDeniedReadTargets } from './sandbox'
import type { LocalBashOperationsOptions } from './types'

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
    const tools = await discoverMacTools(process.env, undefined, options.macToolBins)
    return tools.filter(({ bin }) => !denied.some((path) => contains(path, bin)))
  }
  return []
}
