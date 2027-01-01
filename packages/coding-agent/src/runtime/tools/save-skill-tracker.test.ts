import { describe, expect, it } from 'vitest'
import { createSessionRuntimeState } from '../session/runtime'
import { SKILL_EXTRACTION_REMINDER } from '../../tools/knowledge/save-skill'
import { createSaveSkillTracker } from './save-skill-tracker'

const ENABLED_PREFS = {
  disabledSources: [],
  disabledSkills: [],
  suggestExtraction: true
}

describe('createSaveSkillTracker session quiet mode', () => {
  it('user dismisses a SaveSkill proposal when running a session, then later turns in the same session suppress reminders and tool registration', () => {
    const sessionState = createSessionRuntimeState()
    expect(sessionState.skillExtractionDismissed).toBe(false)

    // Turn 1: eligible before dismissal.
    const turn1 = createSaveSkillTracker(true, ENABLED_PREFS, {}, sessionState)
    expect(turn1.createTool()?.definition.name).toBe('SaveSkill')
    expect(turn1.onVerificationSuccess(true)).toBe(SKILL_EXTRACTION_REMINDER)
    expect(turn1.onVerificationSuccess(true)).toBeUndefined()

    // User denies the SaveSkill proposal -> quiet mode latches on sessionState.
    turn1.onSaveSkillDismissed()
    expect(sessionState.skillExtractionDismissed).toBe(true)

    // Turn 2 in the same session: tool and reminder are both suppressed.
    const turn2 = createSaveSkillTracker(true, ENABLED_PREFS, {}, sessionState)
    expect(turn2.createTool()).toBeUndefined()
    expect(turn2.onVerificationSuccess(true)).toBeUndefined()
  })

  it('user completes SaveSkill successfully without dismissal when running a turn, then later turns remain eligible', () => {
    const sessionState = createSessionRuntimeState()
    const turn1 = createSaveSkillTracker(true, ENABLED_PREFS, {}, sessionState)
    expect(turn1.onVerificationSuccess(true)).toBe(SKILL_EXTRACTION_REMINDER)
    turn1.onSaveSkillSuccess()
    expect(sessionState.skillExtractionDismissed).toBe(false)

    const turn2 = createSaveSkillTracker(true, ENABLED_PREFS, {}, sessionState)
    expect(turn2.createTool()?.definition.name).toBe('SaveSkill')
    expect(turn2.onVerificationSuccess(true)).toBe(SKILL_EXTRACTION_REMINDER)
  })
})
