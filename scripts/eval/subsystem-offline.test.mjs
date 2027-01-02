import * as knowledge from '@mico/coding-agent/knowledge'
import { expect, it } from 'vitest'
import { runSkillsOffline } from './skills-offline.mjs'
import { runOfflineSubsystems, summarizeSubsystems } from './subsystem-offline.mjs'

it('user runs subsystems when context fails, then later probes still report results', async () => {
  const errors = []
  const report = await runOfflineSubsystems(
    {
      context: () => {
        throw new Error('history mismatch')
      },
      skills: () => runSkillsOffline(knowledge),
      calibration: () => ({ matched: 6, expected: 6, passed: true })
    },
    (key, error) => errors.push([key, error.message])
  )

  expect(errors).toEqual([['context', 'history mismatch']])
  expect(report.skills.f1).toBeGreaterThan(0)
  const summary = summarizeSubsystems(JSON.parse(JSON.stringify(report)))
  expect(summary.ok).toBe(false)
  expect(summary.lines).toContainEqual(expect.stringMatching(/Context .*FAIL/))
  expect(summary.lines).toContainEqual(expect.stringMatching(/Grader calibration .*6\/6 .*PASS/))
  expect(summary.lines).toContainEqual(expect.stringMatching(/Skills .*F1 .*PASS/))
  expect(summary.lines).toContainEqual(expect.stringMatching(/Code Mode .*NOT_RUN/))
})

it('user checks CI when the report is missing, then the gate withholds every pass', () => {
  const summary = summarizeSubsystems()
  expect(summary.ok).toBe(false)
  expect(summary.lines.join('\n')).not.toContain('PASS')
})
