// The CLI and the CI gate must agree even when the run produces no results.
export function summarizeNegativeControls({ selected, results }) {
  const pending = new Set(selected)
  let passed = 0
  for (const result of results) {
    if (result.failedAsExpected === true && pending.delete(result.id)) passed++
  }
  const total = selected.length
  return { passed, total, ok: total > 0 && results.length === total && passed === total }
}
