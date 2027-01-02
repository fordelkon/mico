import {
  createSkillSnapshot,
  type SkillPreferences,
  type SkillSnapshot
} from '../../knowledge/skills/snapshot'
import {
  loadRootProjectGuidance,
  RECOMMENDED_GUIDANCE_MAX_BYTES
} from '../../workspace/project-guidance'

/** Workspace sources are captured once; consumers compose policy and execution separately. */
interface WorkspaceSources {
  cwd: string
  skills: SkillSnapshot
  projectInstructions: string | null
  /** Raw UTF-8 byte length of the root guidance source (`deusyu/harness-engineering` 32 KiB discipline). */
  rootGuidanceBytes?: number
  /** True when the root guidance exceeds the 32 KiB Map-not-Manual threshold. */
  rootGuidanceExceedsRecommended?: boolean
  loadInvokedSkill(skillId: string, displayName: string): Promise<string>
}

interface DiscoveryOptions {
  skillPreferences?: SkillPreferences
  discoverGuidance?: boolean
  discoverSkills?: boolean
  projectGuidance?: string
  userHome?: string
  lazySkillBodies?: boolean
}

interface WorkspaceDiscovery {
  cwd: string | null
  skills: SkillSnapshot | undefined
  projectInstructions: string | null
  rootGuidanceBytes?: number
  rootGuidanceExceedsRecommended?: boolean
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
  const [skills, guidance] = await Promise.all([
    cwd !== null && options.discoverSkills !== false
      ? createSkillSnapshot(
          cwd,
          options.userHome,
          options.skillPreferences,
          options.lazySkillBodies ? { lazyBody: true } : undefined
        )
      : undefined,
    options.projectGuidance !== undefined
      ? (() => {
          const rootBytes = Buffer.byteLength(options.projectGuidance, 'utf8')
          return {
            content: options.projectGuidance,
            rootBytes,
            exceedsRecommendedBytes: rootBytes > RECOMMENDED_GUIDANCE_MAX_BYTES
          }
        })()
      : cwd !== null && options.discoverGuidance !== false
        ? loadRootProjectGuidance(cwd)
        : { content: null, rootBytes: 0, exceedsRecommendedBytes: false }
  ])
  const projectInstructions = guidance.content
  const rootGuidanceBytes = guidance.rootBytes
  const rootGuidanceExceedsRecommended = guidance.exceedsRecommendedBytes
  if (!skills || cwd === null) {
    return {
      cwd,
      skills,
      projectInstructions,
      rootGuidanceBytes,
      rootGuidanceExceedsRecommended
    }
  }
  return {
    cwd,
    skills,
    projectInstructions,
    rootGuidanceBytes,
    rootGuidanceExceedsRecommended,
    loadInvokedSkill(skillId: string, displayName: string): Promise<string> {
      return skills.loadForUser(skillId, { displayName })
    }
  }
}

export { prepareWorkspaceSources }
export type { DiscoveryOptions, WorkspaceDiscovery, WorkspaceSources }
