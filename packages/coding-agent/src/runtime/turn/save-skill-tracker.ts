import type { SkillPreferences } from '../../skills/snapshot'
import type { RegisteredAgentTool } from '../../tools/contract'
import { createSaveSkillTool, SKILL_EXTRACTION_REMINDER } from '../../tools/save-skill'
import type { WorkspaceToolOptions } from '../workspace-tools'

function canSuggestExtraction(
  preferences: SkillPreferences | undefined,
  tools: WorkspaceToolOptions
): boolean {
  return Boolean(
    preferences?.suggestExtraction &&
      !preferences.disabledSources.includes('project-agents') &&
      (tools.toolProfile ?? 'full') === 'full' &&
      !tools.operations?.write &&
      !tools.excludeTools?.includes('SaveSkill') &&
      !tools.excludeTools?.includes('Write')
  )
}

interface SaveSkillTracker {
  createTool(): RegisteredAgentTool | undefined
  onSaveSkillSuccess(): void
  onVerificationSuccess(hasUnverifiedModifications: boolean): string | undefined
  onWorkspaceEdit(): void
}

function createSaveSkillTracker(
  unrestricted: boolean,
  preferences: SkillPreferences | undefined,
  tools: WorkspaceToolOptions
): SaveSkillTracker {
  let state: 'waiting' | 'ready' | 'done' =
    unrestricted && canSuggestExtraction(preferences, tools) ? 'waiting' : 'done'

  return {
    createTool(): RegisteredAgentTool | undefined {
      if (state !== 'waiting') return undefined
      return createSaveSkillTool(() => state === 'ready')
    },
    onSaveSkillSuccess(): void {
      if (state === 'ready') state = 'done'
    },
    onVerificationSuccess(hasUnverifiedModifications: boolean): string | undefined {
      if (state === 'waiting' && hasUnverifiedModifications) {
        state = 'ready'
        return SKILL_EXTRACTION_REMINDER
      }
      return undefined
    },
    onWorkspaceEdit(): void {
      if (state === 'ready') state = 'done'
    }
  }
}

export { canSuggestExtraction, createSaveSkillTracker }
export type { SaveSkillTracker }
