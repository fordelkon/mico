import type { ToolRegistry } from './registry'
import {
  createWorkspaceTools,
  type ToolProfile,
  type WorkspaceToolOptions
} from './workspace-tools'

type ToolSetOptions = Omit<WorkspaceToolOptions, 'toolProfile'> & {
  profile?: ToolProfile
}

/**
 * Builds a configured ToolRegistry from a named profile:
 * - `minimal`: Read, Write, Edit, Bash
 * - `read-only`: Read, Glob, Grep
 * - `standard` (default): Read, Write, Edit, Bash, Glob, Grep
 * - `full`: Full workspace toolset equivalent to `createWorkspaceTools`
 */
function createToolSet(cwd: string | null, options: ToolSetOptions = {}): ToolRegistry {
  const { profile = 'standard', ...workspaceOptions } = options
  return createWorkspaceTools(cwd, { ...workspaceOptions, toolProfile: profile })
}

export { createToolSet }
export type { ToolProfile, ToolSetOptions }
