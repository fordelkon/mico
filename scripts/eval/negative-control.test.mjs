import { expect, it } from 'vitest'
import { summarizeNegativeControls } from './negative-control.mjs'

const accepted = { id: 'a', failedAsExpected: true }

it.each([
  ['empty', [], [], 0, false],
  ['incomplete', ['a', 'b'], [accepted], 1, false],
  ['duplicated', ['a', 'b'], [accepted, accepted], 1, false],
  ['unmeasurable', ['a'], [{ id: 'a', failedAsExpected: false }], 0, false],
  ['complete', ['a'], [accepted], 1, true]
])(
  'user checks negative controls when the report is %s, then the gate requires every selected seed to fail',
  (_, selected, results, passed, ok) => {
    expect(summarizeNegativeControls({ selected, results })).toEqual({
      passed,
      total: selected.length,
      ok
    })
  }
)
