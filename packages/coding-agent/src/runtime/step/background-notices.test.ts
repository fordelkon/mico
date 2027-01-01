import { expect, it } from 'vitest'
import { createSessionRuntimeState } from '../session/runtime'
import { ensureSubagentTreeState } from '../session/subagent-state'
import { createBackgroundNotices } from './background-notices'

it('user compacts when a reply is still pending, then only eligible reports return', async () => {
  const sessionState = createSessionRuntimeState()
  const { activeTools, backgroundCompletionNotices: pending } = sessionState
  activeTools.syncAvailableTools(['WaitAgents'])
  pending.set('a', { key: 'a', text: 'Review complete', policyKey: 'current' })
  pending.set('b', { key: 'b', text: 'Hidden report', policyKey: 'other' })
  const notices = createBackgroundNotices({
    signal: new AbortController().signal,
    policyKey: 'current',
    coordinator: undefined,
    handle: {},
    sessionState
  })

  expect(notices.stage()).toEqual(['Review complete'])
  expect(notices.stage()).toEqual([])
  notices.resetStaging()
  activeTools.setActiveTools([])
  expect(await notices.wait()).toBe(false)
  expect(notices.stage()).toBeUndefined()
  activeTools.setActiveTools(['WaitAgents'])
  expect(notices.stage()).toEqual(['Review complete'])
  notices.acknowledge()
  expect(await notices.wait()).toBe(false)
  expect([...pending.keys()]).toEqual(['b'])
})

it('user waits after an empty query when a worker settles, then the report arrives', async () => {
  const sessionState = createSessionRuntimeState()
  sessionState.activeTools.syncAvailableTools(['SpawnAgent'])
  const tree = ensureSubagentTreeState(sessionState)
  const reports: { key: string; text: string }[] = []
  const notices = createBackgroundNotices({
    signal: new AbortController().signal,
    policyKey: 'current',
    coordinator: undefined,
    handle: {
      stageBackgroundNotices: () => reports,
      hasPendingBackgroundNotices: () => reports.length > 0
    },
    sessionState
  })

  expect(notices.stage()).toEqual([])
  reports.push({ key: 'a', text: 'Review complete' })
  tree.settlementRevision = 1
  expect(await notices.wait()).toBe(true)
  expect(notices.stage()).toEqual(['Review complete'])
})
