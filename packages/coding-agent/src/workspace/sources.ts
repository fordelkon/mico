import { createSkillSnapshot, type SkillSnapshot } from '../skills/snapshot'
import { loadProjectInstructions } from './project-guidance'

/** Workspace sources are captured once; consumers compose policy and execution separately. */
interface WorkspaceSources {
  cwd: string
  skills: SkillSnapshot
  projectInstructions: string | null
  loadInvokedSkill(skillId: string, displayName: string): Promise<string>
}

interface DiscoveryOptions {
  discoverGuidance?: boolean
  discoverSkills?: boolean
  projectGuidance?: string
  userHome?: string
}

interface WorkspaceDiscovery {
  cwd: string | null
  skills: SkillSnapshot | undefined
  projectInstructions: string | null
}

function prepareWorkspaceSources(
  cwd: string,
  options?: DiscoveryOptions & { discoverSkills?: true }
): Promise<WorkspaceSources>
function prepareWorkspaceSources(
  cwd: string | null,
  options: DiscoveryOptions
): Promise<WorkspaceDiscovery>
async function prepareWorkspaceSources(
  cwd: string | null,
  options: DiscoveryOptions = {}
): Promise<WorkspaceDiscovery | WorkspaceSources> {
  const [skills, projectInstructions] = await Promise.all([
    cwd !== null && options.discoverSkills !== false
      ? createSkillSnapshot(cwd, options.userHome)
      : undefined,
    options.projectGuidance ??
      (cwd !== null && options.discoverGuidance !== false ? loadProjectInstructions(cwd) : null)
  ])
  if (!skills || cwd === null) return { cwd, skills, projectInstructions }
  return {
    cwd,
    skills,
    projectInstructions,
    loadInvokedSkill(skillId: string, displayName: string): Promise<string> {
      return skills.loadForUser(skillId, { displayName })
    }
  }
}

export { prepareWorkspaceSources }
export type { WorkspaceSources }
